use std::{
    cell::{Cell, RefCell},
    task::{Context, Poll, Waker},
};

use catalog_scope_sync_count_quote::{
    CountAccountSlot, CountSpendHistoryQuery, CountSpendHistoryReads, CountSpendHistoryRow,
    read_count_spend_history,
};
use serde_json::{Value, json, value::RawValue};

const GENERATED_AT: &str = "2026-12-10T06:06:07.009Z";

#[derive(Default)]
struct Reader {
    rows: RefCell<Vec<CountSpendHistoryRow>>,
    seen: RefCell<Vec<Value>>,
    fail: bool,
}

impl CountSpendHistoryReads for Reader {
    type Error = &'static str;

    async fn spend_history(
        &self,
        query: CountSpendHistoryQuery<'_>,
    ) -> Result<Vec<CountSpendHistoryRow>, Self::Error> {
        let (slot, before, limit) = query.bindings();
        self.seen.borrow_mut().push(json!({
            "sql": query.sql(),
            "bindings": [slot, before, limit],
        }));
        if self.fail {
            return Err("disposable fixture read refused");
        }
        Ok(self.rows.take())
    }
}

fn finish<T>(task: impl Future<Output = T>) -> T {
    match std::pin::pin!(task).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("recorder unexpectedly pending"),
    }
}

fn to_row(value: &Value) -> CountSpendHistoryRow {
    CountSpendHistoryRow {
        event_id: value["event_id"].as_str().unwrap().into(),
        quote_id: value["quote_id"].as_str().map(str::to_owned),
        count_kind: value["count_kind"].as_str().map(str::to_owned),
        recorded_at_iso: value["recorded_at"].as_str().unwrap().into(),
        result: Some(RawValue::from_string(value["result"].to_string()).unwrap()),
    }
}

#[test]
fn exact_incumbent_query_slot_bounds_and_wire_rows() {
    // Recorded by invoking the actual Catalog createCountStore(...).history
    // over a query-only recorder that refuses an attempted transaction.
    let fixture: Value = serde_json::from_str(include_str!("spend-history-fixture.json")).unwrap();
    let slot = CountAccountSlot::from_configuration(
        fixture["environment"].as_str().unwrap(),
        fixture["revision"].as_str().unwrap(),
    );
    let reader = Reader {
        rows: RefCell::new(
            fixture["rows"]
                .as_array()
                .unwrap()
                .iter()
                .map(to_row)
                .collect(),
        ),
        ..Reader::default()
    };
    let clock_calls = Cell::new(0);
    let actual = finish(read_count_spend_history(
        &reader,
        &slot,
        Some(75),
        fixture["before"].as_str(),
        || {
            assert_eq!(reader.seen.borrow().len(), 1);
            clock_calls.set(clock_calls.get() + 1);
            fixture["generatedAt"].as_str().unwrap().into()
        },
    ))
    .unwrap();
    assert_eq!(clock_calls.get(), 1);
    assert_eq!(*reader.seen.borrow(), [fixture["query"].clone()]);
    assert_eq!(Value::Array(actual), fixture["output"]);
}

#[test]
fn limits_and_nullable_cursor_are_bound_without_interpolation() {
    let reader = Reader::default();
    let slot = CountAccountSlot::from_configuration("fixture", "fixture-1");
    for (limit, bound) in [(None, 50), (Some(0), 1), (Some(101), 100)] {
        assert_eq!(
            finish(read_count_spend_history(
                &reader,
                &slot,
                limit,
                None,
                || GENERATED_AT.into()
            )),
            Ok(Vec::new())
        );
        let calls = reader.seen.borrow();
        let request = calls.last().unwrap();
        assert_eq!(request["bindings"][1], Value::Null);
        assert_eq!(request["bindings"][2], bound);
    }
    let other = CountAccountSlot::from_configuration("fixture", "fixture-2");
    finish(read_count_spend_history(
        &reader,
        &other,
        None,
        None,
        || GENERATED_AT.into(),
    ))
    .unwrap();
    let calls = reader.seen.borrow();
    assert_eq!(calls[0]["sql"], calls[3]["sql"]);
    assert_ne!(calls[0]["bindings"][0], calls[3]["bindings"][0]);
}

#[test]
fn invalid_rows_do_not_refill_the_page_and_invalid_clock_is_empty() {
    let reader = Reader::default();
    let slot = CountAccountSlot::from_configuration("fixture", "fixture-1");
    let good = json!({
        "event_id": "valid-tail",
        "quote_id": "quote",
        "count_kind": "cards",
        "recorded_at": GENERATED_AT,
        "result": null,
    });
    let mut bad = good.clone();
    bad["quote_id"] = Value::Null;
    *reader.rows.borrow_mut() = (0..100)
        .map(|_| to_row(&bad))
        .chain([to_row(&good)])
        .collect();
    assert!(
        finish(read_count_spend_history(
            &reader,
            &slot,
            Some(100),
            None,
            || GENERATED_AT.into()
        ))
        .unwrap()
        .is_empty()
    );
    *reader.rows.borrow_mut() = vec![to_row(&good)];
    assert!(
        finish(read_count_spend_history(&reader, &slot, None, None, || {
            "bad-clock".into()
        }))
        .unwrap()
        .is_empty()
    );
}

#[test]
fn failed_history_read_is_not_an_empty_receipt() {
    let reader = Reader {
        fail: true,
        ..Reader::default()
    };
    let slot = CountAccountSlot::from_configuration("fixture", "fixture-1");
    assert_eq!(
        finish(read_count_spend_history(
            &reader,
            &slot,
            None,
            None,
            || panic!("unexpected clock")
        )),
        Err("disposable fixture read refused")
    );
    assert_eq!(reader.seen.borrow().len(), 1);
}

#[test]
fn preserves_valid_projection_without_decoding_unselected_jsonb_numbers() {
    let base = json!({
        "event_id": "valid",
        "quote_id": "quote",
        "count_kind": "cards",
        "recorded_at": GENERATED_AT,
    });
    let mut valid = to_row(&base);
    valid.result = Some(
        RawValue::from_string(r#"{"outcome":"complete","evidence":{"unprojected":1e400}}"#.into())
            .unwrap(),
    );
    let mut invalid = to_row(&base);
    invalid.result = Some(RawValue::from_string(r#"{"outcome":1e400}"#.into()).unwrap());
    let reader = Reader {
        rows: RefCell::new(vec![valid, invalid]),
        ..Reader::default()
    };
    let slot = CountAccountSlot::from_configuration("fixture", "fixture-1");
    let actual = finish(read_count_spend_history(&reader, &slot, None, None, || {
        GENERATED_AT.into()
    }))
    .unwrap();
    assert_eq!(actual.len(), 1);
    assert_eq!(actual[0]["outcome"], "complete");
    assert_eq!(actual[0]["observedAt"], Value::Null);
}

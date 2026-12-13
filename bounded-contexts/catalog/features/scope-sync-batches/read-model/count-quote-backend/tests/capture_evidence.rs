use std::{
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

use catalog_scope_sync_count_quote::*;
use serde_json::{
    Value, from_str, json, to_value,
    value::{RawValue, to_raw_value},
};

fn run<T>(future: impl Future<Output = T>) -> T {
    let Poll::Ready(value) = pin!(future).poll(&mut Context::from_waker(Waker::noop())) else {
        panic!("synthetic reads do not suspend");
    };
    value
}

struct Reads {
    expectation: Vec<Value>,
    snapshot: Option<Box<RawValue>>,
    totals: Option<CaptureUsageTotals>,
    rows: Vec<CaptureAcquisitionRow>,
    calls: Vec<Value>,
    fail_totals: bool,
}

impl CaptureEvidenceReads for Reads {
    type Error = &'static str;

    async fn usage_snapshot(
        &mut self,
        query: CaptureUsageSnapshotQuery<'_>,
    ) -> Result<Option<Box<RawValue>>, Self::Error> {
        self.calls.push(json!(["snapshot", query.binding()]));
        Ok(self.snapshot.take())
    }

    async fn usage_totals(
        &mut self,
        query: CaptureUsageTotalsQuery<'_>,
    ) -> Result<Option<CaptureUsageTotals>, Self::Error> {
        let (slot, since) = query.bindings();
        self.calls.push(json!(["totals", slot, since]));
        if self.fail_totals {
            Err("totals failed")
        } else {
            Ok(self.totals.take())
        }
    }

    async fn acquisitions(
        &mut self,
        query: CaptureAcquisitionEvidenceQuery<'_>,
    ) -> Result<Vec<CaptureAcquisitionRow>, Self::Error> {
        self.calls.push(json!(["acquisitions", query.bindings()]));
        Ok(std::mem::take(&mut self.rows))
    }
}

fn fixture() -> (Value, Value) {
    let matrix = from_str(include_str!("capture-evidence-cases.json")).unwrap();
    let receipt: Value = from_str(include_str!("capture-receipt-cases.json")).unwrap();
    (matrix, receipt["full"]["acquisitions"][0].clone())
}

fn read_fixture(
    matrix: &Value,
    case: &Value,
    base: &Value,
    slot: &CountAccountSlot,
) -> (Reads, Value) {
    let mut snapshot = matrix["snapshot"].clone();
    let mode = case["snapshotMode"].as_str();
    match mode {
        Some("unknown") => snapshot["remainingCredits"] = Value::Null,
        Some("exhausted") => snapshot["remainingCredits"] = json!(0),
        Some("unchecked") => snapshot["attemptState"] = json!("not-checked"),
        None | Some("missing") => {}
        _ => panic!("unknown fixture mode"),
    }
    let mut totals = matrix["totals"].clone();
    if case["badTotals"] == true {
        totals["reserved"] = json!("2147483648");
    }
    let rows = case["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|mode| {
            let mut result = json!({"outcome": "complete", "evidence":base["evidence"]});
            match mode.as_str().unwrap() {
                "valid" => {}
                "missing" => result = Value::Null,
                "foreign" => result["evidence"]["sourceId"] = json!("another-debit"),
                "reversed" => result["evidence"]["expiresAt"] = json!("2026-10-13T08:02:00.000Z"),
                "extra" => result["unexpected"] = json!(true),
                _ => panic!("unknown fixture row"),
            }
            CaptureAcquisitionRow {
                debit_id: base["debitId"].as_str().unwrap().to_owned(),
                // 2026-10-13T08:03:00.500Z, from the receipt fixture.
                recorded_at_ms: Some(1_791_878_580_500),
                count_kind: base["kind"].as_str().unwrap().to_owned(),
                result: (!result.is_null()).then(|| to_raw_value(&result).unwrap()),
            }
        })
        .collect();
    let since = if matches!(mode, Some("missing" | "unchecked")) {
        Value::Null
    } else {
        matrix["since"].clone()
    };
    let usage = if case["usage"].is_null() {
        Value::Null
    } else {
        json!({
            "remainingCredits": snapshot["remainingCredits"], "totalCredits": snapshot["totalCredits"],
            "observedAt": snapshot["observedAt"], "creditState": case["usage"], "usedCredits": null,
            "providerUpdatedAt": null, "lagCategory": "documented-window", "bootstrap": "skipped",
            "ageMs": 0, "unreflectedCredits": 3, "reservedCredits": 4, "additionalUsageCredits": 0, "persisted": true,
        })
    };
    let output = json!({
        "complete": case["complete"], "usage": usage,
        "acquisitions": vec![base.clone(); case["kept"].as_u64().unwrap() as usize],
    });
    let expected_calls = vec![
        json!(["snapshot", slot.binding()]),
        json!(["totals", slot.binding(), since]),
        json!([
            "acquisitions",
            [slot.binding(), base["quoteId"].as_str().unwrap()]
        ]),
    ];
    (
        Reads {
            expectation: expected_calls,
            calls: vec![],
            rows,
            fail_totals: false,
            snapshot: (mode != Some("missing")).then(|| to_raw_value(&snapshot).unwrap()),
            totals: Some(CaptureUsageTotals {
                debits: totals["debits"].as_str().unwrap().to_owned(),
                reserved: totals["reserved"].as_str().unwrap().to_owned(),
            }),
        },
        output,
    )
}

#[test]
fn the_retained_receipt_reads_match_the_shared_incumbent_matrix() {
    let slot = CountAccountSlot::from_configuration("staging", "fixture");
    let (matrix, base) = fixture();
    let quote = QuoteId::parse(base["quoteId"].as_str().unwrap()).unwrap();
    for case in matrix["cases"].as_array().unwrap() {
        let (mut db, expected) = read_fixture(&matrix, case, &base, &slot);
        let actual = run(read_count_capture_evidence(&mut db, &slot, quote)).unwrap();
        assert_eq!(to_value(actual).unwrap(), expected, "{}", case["name"]);
        assert_eq!(db.calls, db.expectation, "{}", case["name"]);
    }
}

#[test]
fn the_staging_slot_and_storage_failures_stop_before_later_reads() {
    let (matrix, base) = fixture();
    let quote = QuoteId::parse(base["quoteId"].as_str().unwrap()).unwrap();
    let case = &matrix["cases"][0];
    let prod = CountAccountSlot::from_configuration("production", "fixture");
    let (mut db, _) = read_fixture(&matrix, case, &base, &prod);
    assert!(matches!(
        run(read_count_capture_evidence(&mut db, &prod, quote)),
        Err(CaptureEvidenceError::Refused)
    ));
    assert!(db.calls.is_empty());
    let staging = CountAccountSlot::from_configuration("staging", "fixture");
    let (mut db, _) = read_fixture(&matrix, case, &base, &staging);
    db.fail_totals = true;
    assert!(matches!(
        run(read_count_capture_evidence(&mut db, &staging, quote)),
        Err(CaptureEvidenceError::Storage("totals failed"))
    ));
    assert_eq!(db.calls, db.expectation[..2]);
}

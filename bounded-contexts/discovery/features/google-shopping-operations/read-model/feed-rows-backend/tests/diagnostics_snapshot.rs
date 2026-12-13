use std::{
    cell::RefCell,
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

use chase_sets_discovery_google_shopping_feed_rows::diagnostics_snapshot::{
    DiagnosticsError, DiagnosticsProjection, DiagnosticsReader, read_diagnostics_snapshot,
};
use serde_json::{Value, json};

const NOW: i64 = 1_780_488_000_000;

fn fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../api/diagnostics-snapshot-fixture.json"
    ))
    .unwrap()
}

struct Reader {
    rows: RefCell<Option<Vec<DiagnosticsProjection>>>,
    seen: RefCell<Vec<(&'static str, [u16; 1])>>,
}

impl Reader {
    fn new(rows: Value) -> Self {
        Self {
            rows: RefCell::new(Some(serde_json::from_value(rows).unwrap())),
            seen: RefCell::new(Vec::new()),
        }
    }
}

impl DiagnosticsReader for Reader {
    type Error = &'static str;
    async fn snapshot(
        &self,
        sql: &'static str,
        args: [u16; 1],
    ) -> Result<Vec<DiagnosticsProjection>, Self::Error> {
        self.seen.borrow_mut().push((sql, args));
        self.rows.borrow_mut().take().ok_or("synthetic read error")
    }
}

fn resolve<T>(future: impl Future<Output = T>) -> T {
    let mut future = pin!(future);
    match future
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("fixture reader did not complete synchronously"),
    }
}

#[test]
fn fixed_read_and_full_incumbent_wire_body() {
    let shared = fixture();
    let reader = Reader::new(shared["rows"].clone());
    let actual = resolve(read_diagnostics_snapshot(&reader, Some(50.9), NOW)).unwrap();
    assert_eq!(actual, shared["expected"]);
    let calls = reader.seen.borrow();
    let [(sql, [50])] = calls.as_slice() else {
        panic!("expected one read bound to limit 50");
    };
    assert!(sql.contains("WHERE last_submitted_payload_hash IS NOT NULL"));
    assert!(sql.contains("AND delete_submitted_at IS NULL"));
    assert!(
        sql.contains(
            "ORDER BY COALESCE(last_diagnostic_at, 'epoch'::timestamptz) DESC, row_id ASC"
        )
    );
    assert!(sql.trim_end().ends_with("LIMIT $1"));
}

#[test]
fn sends_one_bound_limit_and_preserves_empty_snapshot() {
    for (input, expected) in [
        (None, 100),
        (Some(0.5), 1),
        (Some(900.0), 500),
        (Some(f64::INFINITY), 100),
    ] {
        let reader = Reader::new(json!([]));
        let body = resolve(read_diagnostics_snapshot(&reader, input, NOW)).unwrap();
        assert_eq!(reader.seen.borrow()[0].1, [expected]);
        assert_eq!(body["rows"], json!([]));
        assert_eq!(
            body["launchImpact"],
            json!({"p0":false,"p1":false,"reasons":[]})
        );
        assert_eq!(
            body["totals"],
            json!({"rows":0,"approved":0,"approvedWithIssues":0,"disapproved":0,"pending":0,"unknown":0})
        );
    }
}

#[test]
fn volume_only_warning_switches_at_five() {
    for count in [4, 5] {
        let warning = fixture()["rows"][1].clone();
        let reader = Reader::new(json!(vec![warning; count]));
        let body = resolve(read_diagnostics_snapshot(&reader, None, NOW)).unwrap();
        assert_eq!(body["activeIssueSeverityCounts"], json!({"WARNING":count}));
        assert_eq!(body["unknownIssueCodeCount"], 0);
        assert_eq!(body["launchImpact"]["p0"], false);
        assert_eq!(body["launchImpact"]["p1"], count == 5);
        assert_eq!(
            body["launchImpact"]["reasons"],
            if count == 5 {
                json!(["5 row(s) have active Merchant issues."])
            } else {
                json!([])
            }
        );
    }
}

#[test]
fn preserves_incumbent_json_for_inherited_severity_names() {
    let mut row = fixture()["rows"][1].clone();
    row["diagnostic_issues"] = json!([
        {"code":"missing_shipping","severity":"__proto__"},
        {"code":"missing_shipping","severity":"constructor"},
        {"code":"missing_shipping","severity":"constructor"},
        {"code":"missing_shipping","severity":"toString"},
        {"code":"missing_shipping","severity":"WARNING"}
    ]);
    let reader = Reader::new(json!([row]));
    let result = resolve(read_diagnostics_snapshot(&reader, None, NOW)).unwrap();
    assert_eq!(
        result["activeIssueSeverityCounts"],
        json!({
            "constructor":"function Object() { [native code] }11",
            "toString":"function toString() { [native code] }1",
            "WARNING":1
        })
    );
    assert_eq!(result["rows"][0]["issues"][0]["severity"], "__proto__");
}

#[test]
fn refuses_invalid_clock_timestamp_overflow_and_failed_reader() {
    let reader = Reader::new(fixture()["rows"].clone());
    assert_eq!(
        resolve(read_diagnostics_snapshot(&reader, None, i64::MAX)),
        Err(DiagnosticsError::InvalidTimestamp)
    );
    assert!(reader.seen.borrow().is_empty());
    assert_eq!(
        resolve(read_diagnostics_snapshot(&reader, Some(1.0), NOW)),
        Err(DiagnosticsError::OverLimit)
    );
    assert_eq!(
        resolve(read_diagnostics_snapshot(&reader, Some(1.0), NOW)),
        Err(DiagnosticsError::Read("synthetic read error"))
    );

    let mut invalid = fixture()["rows"][0].clone();
    invalid["last_diagnostic_at"] = json!(i64::MAX);
    let reader = Reader::new(json!([invalid]));
    assert_eq!(
        resolve(read_diagnostics_snapshot(&reader, None, NOW)),
        Err(DiagnosticsError::InvalidTimestamp)
    );
}

#[test]
fn rejects_malformed_legacy_json_in_both_columns() {
    for field in ["diagnostic_issues", "diagnostic_destination_statuses"] {
        let mut row = fixture()["rows"][0].clone();
        row[field] = json!("invalid-json");
        assert!(serde_json::from_value::<DiagnosticsProjection>(row).is_err());
    }
}

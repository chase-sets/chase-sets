use std::{
    cell::RefCell,
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

use chase_sets_discovery_google_shopping_feed_rows::maintenance_preview::{
    MaintenanceError, MaintenanceProjection, MaintenanceReader, MaintenanceRequest,
    read_maintenance_preview,
};
use serde_json::{Value, json};

const NOW: i64 = 1_780_488_000_000;

struct Reader {
    cleanup: Value,
    refresh: Value,
    calls: RefCell<Vec<Value>>,
}

impl MaintenanceReader for Reader {
    type Error = serde_json::Error;

    async fn cleanup(
        &self,
        sql: &'static str,
        [limit]: [u16; 1],
    ) -> Result<Vec<MaintenanceProjection>, Self::Error> {
        assert!(sql.contains("SELECT 'cleanup' AS action"));
        assert!(sql.contains("(tombstone_status <> 'live' OR eligibility_status <> 'eligible')"));
        assert!(sql.contains("ORDER BY updated_at ASC, row_id ASC"));
        assert!(sql.trim_end().ends_with("LIMIT $1"));
        self.calls.borrow_mut().push(json!([limit]));
        serde_json::from_value(self.cleanup.clone())
    }

    async fn refresh(
        &self,
        sql: &'static str,
        (cutoff, limit): (&str, u16),
    ) -> Result<Vec<MaintenanceProjection>, Self::Error> {
        assert!(sql.contains("SELECT 'refresh' AS action"));
        assert!(sql.contains("COALESCE(last_accepted_at, last_submitted_at) <= $1::timestamptz"));
        assert!(
            sql.contains("ORDER BY COALESCE(last_accepted_at, last_submitted_at) ASC, row_id ASC")
        );
        assert!(sql.trim_end().ends_with("LIMIT $2"));
        self.calls.borrow_mut().push(json!([cutoff, limit]));
        serde_json::from_value(self.refresh.clone())
    }
}

fn resolve<T>(future: impl Future<Output = T>) -> T {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("fixture reader did not complete synchronously"),
    }
}

fn fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../api/maintenance-preview-fixture.json"
    ))
    .unwrap()
}

fn request() -> MaintenanceRequest<'static> {
    MaintenanceRequest {
        mode: None,
        limit: Some(1.0),
        refresh_window_days: None,
        now_ms: NOW,
    }
}

#[test]
fn matches_the_incumbent_wire_and_exact_shared_page_budget() {
    let fixture = fixture();
    for case in fixture["cases"].as_array().unwrap() {
        let reader = Reader {
            cleanup: json!([fixture["rows"][0]]),
            refresh: json!([fixture["rows"][1]]),
            calls: Default::default(),
        };
        let request = MaintenanceRequest {
            mode: case["request"]["mode"].as_str(),
            now_ms: fixture["nowMs"].as_i64().unwrap(),
            limit: case["request"]["limit"].as_f64(),
            refresh_window_days: case["request"]["refreshWindowDays"].as_f64(),
        };
        assert_eq!(
            resolve(read_maintenance_preview(&reader, request)).unwrap(),
            case["expected"],
            "{}",
            case["name"]
        );
        assert_eq!(json!(reader.calls.into_inner()), case["binds"]);
    }
}

#[test]
fn refuses_an_invalid_clock_or_cutoff_before_reading() {
    let reader = Reader {
        cleanup: Value::Null,
        refresh: Value::Null,
        calls: Default::default(),
    };
    for request in [
        MaintenanceRequest {
            now_ms: i64::MAX,
            ..request()
        },
        MaintenanceRequest {
            refresh_window_days: Some(101_000_000.0),
            ..request()
        },
    ] {
        assert!(matches!(
            resolve(read_maintenance_preview(&reader, request)),
            Err(MaintenanceError::InvalidTimestamp)
        ));
    }
    assert!(reader.calls.borrow().is_empty());
}

#[test]
fn refuses_excess_or_wrong_action_before_a_second_read() {
    let fixture = fixture();
    let reader = Reader {
        cleanup: json!([fixture["rows"][0], fixture["rows"][0]]),
        refresh: Value::Null,
        calls: Default::default(),
    };
    assert!(matches!(
        resolve(read_maintenance_preview(&reader, request())),
        Err(MaintenanceError::OverLimit)
    ));
    assert_eq!(*reader.calls.borrow(), [json!([1])]);
    let reader = Reader {
        cleanup: json!([fixture["rows"][1]]),
        refresh: Value::Null,
        calls: Default::default(),
    };
    assert!(matches!(
        resolve(read_maintenance_preview(&reader, request())),
        Err(MaintenanceError::UnexpectedAction)
    ));
    assert_eq!(*reader.calls.borrow(), [json!([1])]);
}

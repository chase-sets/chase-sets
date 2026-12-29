use std::{
    cell::{Cell, RefCell},
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

use chase_sets_discovery_google_shopping_feed_rows::{
    FeedFilter, FeedRowsPlan, PageParam,
    response::{
        FeedRowsCounts, FeedRowsError, FeedRowsProjection, FeedRowsReader, FeedRowsRequest,
        read_feed_rows,
    },
};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    filter: String,
    search: String,
    limit: Option<f64>,
    refresh_window_days: Option<f64>,
    now_ms: i64,
}

impl Request {
    fn typed(&self) -> FeedRowsRequest<'_> {
        FeedRowsRequest {
            filter: FeedFilter::from_wire(&self.filter),
            search: &self.search,
            limit: self.limit,
            refresh_window_days: self.refresh_window_days,
            now_ms: self.now_ms,
        }
    }
}

#[derive(Deserialize)]
struct Fixture {
    request: Request,
    summary: FeedRowsCounts,
    row: FeedRowsProjection,
    expected: Value,
}

#[derive(Default)]
struct Reader {
    count: RefCell<Option<FeedRowsCounts>>,
    rows: RefCell<Vec<FeedRowsProjection>>,
    calls: Cell<u8>,
}

impl FeedRowsReader for Reader {
    type Error = &'static str;

    async fn counts(&self, plan: &FeedRowsPlan<'_>) -> Result<Option<FeedRowsCounts>, Self::Error> {
        assert_eq!(self.calls.replace(1), 0);
        let (sql, [cutoff]) = plan.summary();
        assert!(!sql.contains("LIMIT"));
        assert_eq!(cutoff, "2026-06-01T12:00:00.000Z");
        Ok(self.count.take())
    }

    async fn page(&self, plan: &FeedRowsPlan<'_>) -> Result<Vec<FeedRowsProjection>, Self::Error> {
        assert_eq!(self.calls.replace(2), 1);
        let (sql, params) = plan.page();
        assert!(sql.contains("sync_status = 'failed'"));
        assert!(sql.contains("LIMIT $2"));
        assert_eq!(
            params,
            [
                PageParam::LikePattern(r"%lst\_\%%".to_owned()),
                PageParam::Limit(1)
            ],
        );
        Ok(self.rows.take())
    }
}

fn run<F: Future>(future: F) -> F::Output {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("synthetic reader should not suspend"),
    }
}

fn fixture() -> Fixture {
    serde_json::from_str(include_str!("feed-rows-wire-fixture.json")).unwrap()
}

#[test]
fn produces_the_incumbent_body_with_no_internal_projection_fields() {
    let fixture = fixture();
    let reader = Reader {
        count: RefCell::new(Some(fixture.summary)),
        rows: RefCell::new(vec![fixture.row]),
        ..Reader::default()
    };
    let body = run(read_feed_rows(&reader, fixture.request.typed())).unwrap();
    assert_eq!(reader.calls.get(), 2);
    assert_eq!(body, fixture.expected);
}

#[test]
fn invalid_clock_and_window_stop_before_reads() {
    let fixture = fixture();
    let reader = Reader::default();
    for request in [
        FeedRowsRequest {
            now_ms: i64::MIN,
            ..fixture.request.typed()
        },
        FeedRowsRequest {
            refresh_window_days: Some(1e16),
            ..fixture.request.typed()
        },
        // It would begin in the year 0.
        FeedRowsRequest {
            refresh_window_days: Some(740_000.0),
            ..fixture.request.typed()
        },
    ] {
        assert_eq!(
            run(read_feed_rows(&reader, request)),
            Err(FeedRowsError::InvalidTimestamp)
        );
    }
    assert_eq!(reader.calls.get(), 0);
}

#[test]
fn empty_projection_returns_a_global_zero_summary_and_no_rows() {
    let fixture = fixture();
    let reader = Reader::default();
    let body = run(read_feed_rows(&reader, fixture.request.typed())).unwrap();
    assert_eq!(reader.calls.get(), 2);
    assert_eq!(body["rows"].as_array().unwrap().len(), 0);
    let summary = body["summary"].as_object().unwrap();
    assert_eq!(summary.len(), 10);
    assert!(summary.values().all(|count| count.as_u64() == Some(0)));
}

#[test]
fn decodes_old_json_columns_before_the_presentation_rules() {
    let mut fixture: Value =
        serde_json::from_str(include_str!("feed-rows-wire-fixture.json")).unwrap();
    let row = &mut fixture["row"];
    row["exclusion_reasons"] =
        Value::String(r#"["",null,0,-0,1e21,1e-7,true,{"a":1},[null,"image",false]]"#.to_owned());
    row["image_exclusion_reasons"] = serde_json::json!({"not_an_array": true});
    row["diagnostic_issues"] = Value::String(
        r#"[null,"old",[],
            {"code":" INVALID_PRICE ","known":"false","resolvedAt":0},
            {"code":"invalid_image","known":false,"resolvedAt":" "},
            {"code":"old_unknown","resolvedAt":"2026-04-01"}]"#
            .to_owned(),
    );
    let decoded: Fixture = serde_json::from_value(fixture).unwrap();
    let reader = Reader {
        rows: RefCell::new(vec![decoded.row]),
        ..Reader::default()
    };
    let body = run(read_feed_rows(&reader, decoded.request.typed())).unwrap();
    let [row] = body["rows"].as_array().unwrap().as_slice() else {
        panic!("expected one row");
    };
    assert_eq!(
        row["exclusionReasons"],
        serde_json::json!([
            "null",
            "0",
            "0",
            "1e+21",
            "1e-7",
            "true",
            "[object Object]",
            ",image,false"
        ]),
    );
    assert_eq!(row["imageExclusionReasons"], serde_json::json!([]));
    assert_eq!(row["activeIssueCount"], 3);
    assert_eq!(row["unknownIssueCodeCount"], 2);
    assert_eq!(row["blockingIssueCount"], 12);
}

#[test]
fn reads_a_time_as_milliseconds_or_as_the_text_of_a_date() {
    let read = |change: &dyn Fn(&mut Value)| {
        let mut fixture: Value =
            serde_json::from_str(include_str!("feed-rows-wire-fixture.json")).unwrap();
        change(&mut fixture["row"]);
        serde_json::from_value::<Fixture>(fixture).map(|fixture| fixture.row)
    };
    let row = read(&|row| {
        row["updated_at"] = "2026-06-03T12:00:00.050Z".into();
        row["last_submitted_at"] = "1969-12-31T23:59:59.999Z".into();
    })
    .unwrap();
    assert_eq!(row.updated_at, 1_780_488_000_050);
    assert_eq!(row.last_submitted_at, Some(-1));
    assert_eq!(row.last_accepted_at, None);
    for (column, value) in [
        ("updated_at", Value::Null),
        ("updated_at", "yesterday".into()),
        ("last_accepted_at", 1.5.into()),
    ] {
        assert!(
            read(&|row| row[column] = value.clone()).is_err(),
            "{column}"
        );
    }
}

#[test]
fn rejects_invalid_json_text_and_uncoercible_reason_objects() {
    for reasons in [
        serde_json::json!("not-json"),
        serde_json::json!([{"toString": 1}]),
    ] {
        let mut fixture: Value =
            serde_json::from_str(include_str!("feed-rows-wire-fixture.json")).unwrap();
        fixture["row"]["exclusion_reasons"] = reasons;
        assert!(serde_json::from_value::<Fixture>(fixture).is_err());
    }
}

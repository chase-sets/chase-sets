use catalog_scope_sync_count_quote::{CaptureClassificationRefused, classify_count_capture_draft};
use serde_json::{Value, from_str, json, value::to_raw_value};

fn fixture() -> Value {
    from_str(include_str!("capture-receipt-cases.json")).unwrap()
}

fn draft(value: &Value) -> Value {
    let mut draft = value.clone();
    draft.as_object_mut().unwrap().remove("classification");
    draft
}

#[test]
fn recomputes_stop_and_does_not_trust_the_shape_only_full_fixture() {
    let f = fixture();
    let raw = to_raw_value(&draft(&f["stop"])).unwrap();
    let computed = classify_count_capture_draft(&raw).unwrap();
    assert_eq!(
        from_str::<Value>(computed.receipt().get()).unwrap(),
        f["stop"]
    );
    let raw = to_raw_value(&draft(&f["full"])).unwrap();
    let computed = classify_count_capture_draft(&raw).unwrap();
    let actual: Value = from_str(computed.receipt().get()).unwrap();
    assert_eq!(actual["classification"]["verdict"], "FAILED");
    assert_eq!(actual["classification"]["reasons"][0], "phase-cap");
    assert_eq!(
        actual["classification"]["acceptance"]["9431-ac7"]["verdict"],
        "FAILED"
    );
    assert_eq!(
        actual["classification"]["acceptance"]["9424-ac5"]["verdict"],
        "FAILED"
    );
    assert_eq!(draft(&actual), draft(&f["full"]));
}

#[test]
fn caller_classification_and_impossible_stop_time_are_invalid_and_leak_precedes_shape() {
    let f = fixture();
    assert!(matches!(
        classify_count_capture_draft(&to_raw_value(&f["full"]).unwrap()),
        Err(CaptureClassificationRefused::InvalidReceipt)
    ));
    let mut stop = draft(&f["stop"]);
    stop["evidence"]["frozenAt"] = json!("2026-10-13T08:30:00.000Z");
    assert!(matches!(
        classify_count_capture_draft(&to_raw_value(&stop).unwrap()),
        Err(CaptureClassificationRefused::InvalidReceipt)
    ));
    let mut full = draft(&f["full"]);
    full["authority"]["deployment"]["jobName"] = json!("synthetic bearer\tmarker");
    assert!(matches!(
        classify_count_capture_draft(&to_raw_value(&full).unwrap()),
        Err(CaptureClassificationRefused::ReceiptLeak)
    ));
    assert!(matches!(
        classify_count_capture_draft(
            &to_raw_value(&json!({"nested":{"sessionId":"synthetic"}})).unwrap()
        ),
        Err(CaptureClassificationRefused::ReceiptLeak)
    ));
}

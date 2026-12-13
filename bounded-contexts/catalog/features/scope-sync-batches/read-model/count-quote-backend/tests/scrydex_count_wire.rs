use catalog_scope_sync_count_quote::{ScrydexCountKind, ScrydexCountRequest, ScrydexPageOneCount};
use serde_json::{
    Value, json,
    value::{RawValue, to_raw_value},
};

fn fixture() -> Value {
    serde_json::from_str(include_str!("scrydex-count-wire-cases.json")).unwrap()
}

#[test]
fn count_request_matches_incumbent_path_ordered_query_and_fingerprint() {
    for case in fixture()["requests"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let kind = match case["kind"].as_str().unwrap() {
            "OnePieceCards" => ScrydexCountKind::OnePieceCards,
            "LorcanaCards" => ScrydexCountKind::LorcanaCards,
            "OnePieceSealed" => ScrydexCountKind::OnePieceSealed,
            unexpected => panic!("unrecognized fixture kind: {unexpected}"),
        };
        let request =
            ScrydexCountRequest::page_one(kind, case["parent"].as_str().unwrap()).unwrap();
        assert_eq!(request.path(), case["path"].as_str().unwrap(), "{name}");
        assert_eq!(json!(request.query()), case["query"], "{name}");
        assert_eq!(
            request.fingerprint().unwrap(),
            case["fingerprint"].as_str().unwrap(),
            "{name}"
        );
    }
    assert!(ScrydexCountRequest::page_one(ScrydexCountKind::OnePieceCards, " \t").is_none());
    assert!(ScrydexCountRequest::page_one(ScrydexCountKind::OnePieceSealed, "").is_none());
}

#[test]
fn count_decoder_matches_incumbent_without_retaining_provider_rows() {
    for case in fixture()["pages"].as_array().unwrap() {
        let observed = ScrydexPageOneCount::decode(&to_raw_value(&case["body"]).unwrap());
        assert_eq!(json!(observed), case["result"], "{}", case["name"]);
    }
    let float_numbers: Box<RawValue> = serde_json::from_str(
        r#"{"total_count":1,"totalCount":1.0000000000000001,"page_size":2e0,"page":1.0,"count":1.0,"data":[null]}"#,
    )
    .unwrap();
    assert_eq!(
        json!(ScrydexPageOneCount::decode(&float_numbers)),
        json!({"totalCount":1,"pageSize":2,"returnedPage":1,"returnedItemCount":1})
    );
}

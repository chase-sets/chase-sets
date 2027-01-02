use super::*;
use crate::confirm::HELD;

const QUOTE: &str = "3b241101-e2bb-4255-8caf-4136c566a962";

fn sent() -> Value {
    json!({ "quoteId": QUOTE, "fingerprint": "0a".repeat(32) })
}

fn with(name: &str, value: Value) -> Value {
    let mut sent = sent();
    sent[name] = value;
    sent
}

fn told<T>(stop: Result<T, Stop>) -> (StatusCode, Value) {
    match stop {
        Err(Stop::Told(answer)) => (answer.status, answer.body),
        Err(Stop::Failed(failed)) => panic!("{failed:?}"),
        Ok(_) => panic!("nothing was refused"),
    }
}

#[test]
fn a_quote_is_paid_for_by_its_id_and_its_fingerprint() {
    for (sent, is_whole, reserve) in [
        (sent(), false, None),
        (with("admission", json!("whole-quote")), true, None),
        (
            with("periodReserve", json!({ "a": 1 })),
            false,
            Some(json!({ "a": 1 })),
        ),
        // Null is a reserve that says nothing.
        (with("periodReserve", Value::Null), false, Some(Value::Null)),
    ] {
        let Ok(read) = asked(&sent) else {
            panic!("{sent} is refused");
        };
        assert_eq!((read.quote_id, read.is_whole), (QUOTE, is_whole), "{sent}");
        assert_eq!(read.fingerprint, "0a".repeat(32));
        assert_eq!(read.reserve, reserve.as_ref(), "{sent}");
    }
    for sent in [
        Value::Null,
        json!([]),
        json!({}),
        json!({ "quoteId": QUOTE }),
        json!({ "fingerprint": "0a".repeat(32) }),
        with("quoteId", json!("quote")),
        with("quoteId", json!(1)),
        with("fingerprint", json!("0a")),
        with("fingerprint", json!("0A".repeat(32))),
        with("fingerprint", json!("0g".repeat(32))),
        with("fingerprint", json!(1)),
        with("admission", json!("ordinary")),
        with("admission", Value::Null),
        with("cap", json!(1)),
    ] {
        let (status, body) = told(asked(&sent));
        assert_eq!(status, StatusCode::BAD_REQUEST, "{sent}");
        assert_eq!(body["error"]["code"], "invalid-count-request", "{sent}");
    }
}

#[test]
fn a_period_without_room_is_told_with_what_was_decided() {
    let (status, body) = told::<()>(Err(capped(None)));
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"]["code"], "usage-period-cap");
    assert_eq!(body["error"].get("decision"), Some(&Value::Null));
}

#[test]
fn what_could_not_be_kept_is_refused_or_has_failed() {
    use CountLedgerOperationError::{Refused, Storage};
    use CountLedgerWriteError::{Commit, Operation, Rollback};
    let failed = || Failed("lost".into());
    for refusal in [
        Operation(Refused),
        Rollback {
            operation: Refused,
            error: failed(),
        },
    ] {
        let (status, body) = told::<()>(Err(unkept(refusal)));
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(body["error"]["code"], HELD[0]);
    }
    for failure in [Operation(Storage(failed())), Commit(failed())] {
        assert!(matches!(unkept(failure), Stop::Failed(_)));
    }
}

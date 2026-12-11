use std::{
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

use catalog_scope_sync_count_quote::*;
use serde_json::{
    Value, json,
    value::{RawValue, to_raw_value},
};

struct Issuer<'a> {
    fixture: &'a Value,
    case: &'a Value,
    trace: Vec<&'static str>,
    appended: Option<Box<RawValue>>,
    invalid_target: bool,
    invalid_id: bool,
    bad_clock: bool,
    fail_append: bool,
}

impl<'a> Issuer<'a> {
    fn new(fixture: &'a Value, case: &'a Value) -> Self {
        Self {
            fixture,
            case,
            trace: vec![],
            appended: None,
            invalid_target: false,
            invalid_id: false,
            bad_clock: false,
            fail_append: false,
        }
    }

    fn targets(&self) -> Vec<Value> {
        self.case["targets"].as_array().unwrap().iter().map(|index| {
            let spec = &self.fixture["targets"][index.as_u64().unwrap() as usize];
            let query = &self.fixture["query"];
            let source = if spec["cached"] == true {
                json!({
                    "query": query, "validationKind":"complete-cache", "sourceId":"synthetic-cache",
                    "totalCount":3, "pageSize":9, "observedAt":self.fixture["now"], "expiresAt":self.fixture["expires"]
                })
            } else { Value::Null };
            json!({"query":query,"scopeRecordId":spec["scopeRecordId"],"blocked":spec["blocked"],"source":source})
        }).collect()
    }
}

impl CountSelectionReads for Issuer<'_> {
    type ResolveError = &'static str;

    async fn resolve_count_selection(
        &mut self,
        selection: &RawValue,
    ) -> Result<CountSelectionResolution, Self::ResolveError> {
        self.trace.push("resolve");
        assert_eq!(
            serde_json::from_str::<Value>(selection.get()).unwrap(),
            self.fixture["selection"]
        );
        let mut targets = self.targets();
        if self.invalid_target {
            targets[0]["scopeRecordId"] = json!("");
        }
        Ok(CountSelectionResolution {
            membership_fingerprint: self.fixture["membershipFingerprint"]
                .as_str()
                .unwrap()
                .into(),
            targets: targets
                .iter()
                .map(|item| to_raw_value(item).unwrap())
                .collect(),
        })
    }

    fn now_unix_ms(&self) -> i64 {
        if self.bad_clock {
            i64::MAX
        } else {
            self.fixture["nowMs"].as_i64().unwrap()
        }
    }
}

impl CountQuoteContext for Issuer<'_> {
    type LedgerError = &'static str;

    async fn read_count_authority(&mut self) -> Result<ObservedCountAuthority, Self::LedgerError> {
        self.trace.push("authority");
        Ok(ObservedCountAuthority {
            fingerprint: self.fixture["authorityFingerprint"]
                .as_str()
                .unwrap()
                .into(),
            allowed: self.case["authorityAllowed"].as_bool().unwrap(),
            headroom: self.case["headroom"]
                .as_u64()
                .map(|headroom| headroom as u32),
        })
    }

    fn count_acquisition_enabled(&self) -> bool {
        self.case["enabled"].as_bool().unwrap()
    }
}

impl CountQuoteIssuingPorts for Issuer<'_> {
    fn new_count_quote_id(&mut self) -> Result<String, Self::LedgerError> {
        self.trace.push("id");
        Ok(if self.invalid_id {
            "00000000-0000-7000-8000-000000000001"
        } else {
            self.fixture["quoteId"].as_str().unwrap()
        }
        .into())
    }

    async fn append_quoted(&mut self, write: NewCountQuote<'_>) -> Result<(), Self::LedgerError> {
        self.trace.push("append-one");
        let (id, payload) = write.bindings();
        assert_eq!(id, self.fixture["quoteId"].as_str().unwrap());
        assert!(self.appended.replace(payload.to_owned()).is_none());
        if self.fail_append {
            Err("unacknowledged append")
        } else {
            Ok(())
        }
    }
}

fn fixture() -> Value {
    serde_json::from_str(include_str!("count-issuance-cases.json")).unwrap()
}

fn owner(fixture: &Value) -> QuoteOwner {
    let owner = &fixture["owner"];
    QuoteOwner::from_admitted_context(
        owner["tenant"].as_str().unwrap(),
        owner["account"].as_str().unwrap(),
        owner["user"].as_str().unwrap(),
    )
}

fn issue(
    ports: &mut Issuer<'_>,
    cap: Option<f64>,
) -> Result<Box<RawValue>, CountAcquireError<&'static str, &'static str>> {
    let owner = owner(ports.fixture);
    let selection = to_raw_value(&ports.fixture["selection"]).unwrap();
    let request = CountQuoteRequest {
        owner: &owner,
        selection: &selection,
        cap,
    };
    match pin!(issue_count_quote(request, ports)).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("synchronous fixture waited"),
    }
}

#[test]
fn incumbent_quote_wire_and_owner_wrapper_round_trip_through_the_native_reader() {
    let fixture = fixture();
    for case in fixture["cases"].as_array().unwrap() {
        let mut ports = Issuer::new(&fixture, case);
        let raw = issue(&mut ports, case["requested"].as_f64()).unwrap();
        let quote: Value = serde_json::from_str(raw.get()).unwrap();
        assert_eq!(
            quote,
            json!({
                "quoteId":fixture["quoteId"],"membershipFingerprint":fixture["membershipFingerprint"],"targets":ports.targets(),
                "authority":{"fingerprint":fixture["authorityFingerprint"],"headroom":case["headroom"],"allowed":case["allowed"]},
                "selection":fixture["selection"],"plannedCredits":case["planned"],"cap":case["cap"],"expiresAt":fixture["expires"],
                "state":"quoted","fingerprint":case["fingerprint"]
            }),
            "{}",
            case["name"]
        );
        assert_eq!(ports.trace, ["resolve", "authority", "id", "append-one"]);
        let payload = ports.appended.as_deref().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(payload.get()).unwrap(),
            json!({"quote":quote,"owner":fixture["owner"]["fingerprint"]})
        );
        let id = fixture["quoteId"].as_str().unwrap();
        assert_eq!(
            verify_owned_quote(Some(payload), id, &owner(&fixture))
                .unwrap()
                .get(),
            raw.get()
        );
        let foreign = QuoteOwner::from_admitted_context("other", "acc_test", "usr_test");
        assert!(verify_owned_quote(Some(payload), id, &foreign).is_err());
    }
}

#[test]
fn refusal_and_lost_ack_never_publish_or_retry_a_quote() {
    let fixture = fixture();
    let case = &fixture["cases"][0];
    for cap in fixture["invalidCaps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|value| value.as_f64().unwrap())
        .chain([f64::NAN, f64::INFINITY])
    {
        let mut ports = Issuer::new(&fixture, case);
        assert!(matches!(
            issue(&mut ports, Some(cap)),
            Err(CountAcquireError::Refused(_))
        ));
        assert_eq!(ports.trace, ["resolve", "authority"]);
    }
    for reason in ["target", "id", "clock", "append"] {
        let mut ports = Issuer::new(&fixture, case);
        ports.invalid_target = reason == "target";
        ports.invalid_id = reason == "id";
        ports.bad_clock = reason == "clock";
        ports.fail_append = reason == "append";
        let error = issue(&mut ports, None).unwrap_err();
        if reason == "append" {
            assert_eq!(error, CountAcquireError::Ledger("unacknowledged append"));
            assert_eq!(ports.trace, ["resolve", "authority", "id", "append-one"]);
        } else {
            assert_eq!(error, CountAcquireError::Refused(QuoteRefused));
            assert!(!ports.trace.contains(&"append-one"));
        }
    }
}

use super::*;
use crate::scan::{Milestone, Scan};

fn scan<'a>(detail: Option<&'a str>, at: &'a Value) -> Scan<'a> {
    Scan {
        event: "evt_carrier",
        remedy: "rem_1",
        policy: "returns-3",
        detail,
        at,
    }
}
fn metadata() -> Value {
    json!({
        "correlationRemedyId": "rem_1", "causationId": "evt_carrier",
        "idempotencyKey": "return-tracking:evt_carrier", "policyVersion": "returns-3",
    })
}

#[test]
fn a_status_means_a_step_or_trouble_or_nothing() {
    use Milestone::*;
    for (status, detail, expected) in [
        ("delivered", "", Delivered),
        (
            "delivered",
            "Damaged on arrival",
            Exception("damaged-in-transit"),
        ),
        (
            "delivered",
            "return to sender",
            Exception("delivery-failed"),
        ),
        ("RETURN_TO_SENDER", "lost", Exception("delivery-failed")),
        ("pre_transit", "", CarrierAccepted),
        ("unknown", "Picked up by the carrier", CarrierAccepted),
        ("in_transit", "", InTransit),
        ("in_transit", "accepted", CarrierAccepted),
        ("failure", "", Exception("carrier-delay")),
        ("error", "", Exception("other")),
        ("unknown", "undeliverable", Exception("delivery-failed")),
        ("unknown", "", Ignored),
    ] {
        assert_eq!(
            Milestone::of(Some(status), Some(detail)),
            expected,
            "{status} {detail}"
        );
    }
    assert_eq!(Milestone::of(None, None), Ignored);
}

#[test]
fn a_scan_moves_a_return_on_and_never_back() {
    let at = json!(AT);
    let of = |state: &Return, milestone| state.scan(milestone, &scan(Some(" Seen "), &at));
    let ready = read([ready()]);
    let accepted = json!({
        "returnShipmentId": "rsh_1", "remedyId": "rem_1", "supportRequestId": null,
        "detail": "Seen", "metadata": metadata(), "occurredAt": AT,
    });
    let step = |kind: &str| format!("fulfillment.return-shipment.{kind}.v1");
    let (kind, event) = of(&ready, Milestone::CarrierAccepted).unwrap().unwrap();
    assert_eq!((kind, event), (step("carrier-accepted").as_str(), accepted));
    let moving = json!({
        "returnShipmentId": "rsh_1", "detail": "Seen", "metadata": metadata(), "occurredAt": AT,
    });
    let (kind, event) = of(&ready, Milestone::InTransit).unwrap().unwrap();
    assert_eq!(
        (kind, event),
        (step("in-transit-recorded").as_str(), moving)
    );
    let arrived = read([moved("delivered.v1")]);
    for late in [
        Milestone::CarrierAccepted,
        Milestone::InTransit,
        Milestone::Delivered,
        Milestone::Ignored,
    ] {
        assert_eq!(of(&arrived, late), Ok(None), "{late:?}");
    }
    let (kind, event) = of(&arrived, Milestone::Exception("other"))
        .unwrap()
        .unwrap();
    let raised = json!({
        "returnShipmentId": "rsh_1", "exceptionType": "other", "notes": "Seen",
        "metadata": metadata(), "raisedAt": AT,
    });
    assert_eq!((kind, event), (step("exception-raised").as_str(), raised));
}

#[test]
fn a_return_that_is_over_or_anothers_takes_no_scan() {
    let at = json!(AT);
    for end in ["cancelled.v1", "expired.v1"] {
        let over = read([moved(end)]);
        for milestone in [Milestone::Delivered, Milestone::Exception("other")] {
            assert_eq!(
                over.scan(milestone, &scan(None, &at)),
                Err(Refused),
                "{end}"
            );
        }
    }
    let taken_in = read([moved("facility-intake-completed.v1")]);
    let late = |milestone| taken_in.scan(milestone, &scan(None, &at));
    assert_eq!(late(Milestone::Delivered), Ok(None));
    assert_eq!(late(Milestone::Exception("other")), Err(Refused));
    let anothers = Scan {
        remedy: "rem_2",
        ..scan(None, &at)
    };
    assert_eq!(
        read([ready()]).scan(Milestone::Delivered, &anothers),
        Err(Refused)
    );
}

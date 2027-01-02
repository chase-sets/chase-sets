use super::{AT, read, ready};
use crate::support::*;
use crate::*;

fn party(name: &str) -> Value {
    json!({
        "name": name, "company": null, "line1": "1 Main St", "line2": "Apt 2",
        "city": "Austin", "state": "TX", "postalCode": "78701", "country": "us",
        "phone": null, "email": null, "verification": null,
    })
}

fn plan(packages: Value) -> Option<Value> {
    Some(json!({ "packages": packages }))
}

fn parcel(service: &str) -> Value {
    json!({
        "mailpieceClass": "parcel", "serviceLevel": service, "weightOunces": 6,
        "lengthInches": 9, "widthInches": 6, "heightInches": 1.5,
    })
}

fn source() -> Source {
    Source {
        order: "ord_1".into(),
        shipment: "shp_9".into(),
        seller: "acc_seller".into(),
        lines: json!(["oli_2", "oli_1"]),
        destination: party("Buyer"),
        origin: party("Seller"),
        plan: plan(json!([parcel("ground-parcel")])),
        remedy: Some(("sup_1".into(), "return-to-seller".into())),
    }
}

fn case(flow: &'static str) -> Case<'static> {
    Case {
        support: "sup_1",
        flow: Some(flow),
        ship_by: Some("2027-01-07T12:00:00.000Z"),
        return_by: Some("2027-01-23T12:00:00.000Z"),
    }
}

const DAMAGED: Case<'static> = Case {
    support: "sup_1",
    flow: Some("product-damaged"),
    ship_by: Some("2027-01-07T12:00:00.000Z"),
    return_by: Some("2027-01-23T12:00:00.000Z"),
};

fn of(source: Source) -> Directive<'static> {
    Directive::of(&DAMAGED, source).unwrap_or_else(|unready| panic!("{}", unready.0))
}

fn unready(case: &Case<'_>, source: Source) -> &'static str {
    match Directive::of(case, source) {
        Ok(_) => "ready",
        Err(unready) => unready.0,
    }
}

#[test]
fn a_case_asks_for_its_return_as_the_incumbent_does() {
    let address = |name| {
        let mut address = party(name);
        address["country"] = "US".into();
        address
    };
    let requested = json!({
        "returnShipmentId": "rsh_1",
        "remedyId": "rmd_1",
        "supportRequestId": "sup_1",
        "orderId": "ord_1",
        "outboundShipmentId": "shp_9",
        "affectedOrderLineIds": ["oli_1", "oli_2"],
        "returnDirective": "return-to-seller",
        "shipFromSnapshot": address("Buyer"),
        "destinationSnapshot": {
            "destinationType": "seller",
            "sellerAccountId": "acc_seller",
            "snapshotVersion": "outbound-shipment-origin-v1",
            "displayName": "Seller return",
            "displayInstructions":
                "Use the provided label and keep the carrier receipt until the return is complete.",
            "postalAddress": address("Seller"),
            "region": "us",
            "selectedAt": AT,
        },
        "packageRequirements": {
            "lengthInches": 9, "widthInches": 6, "heightInches": 1.5, "weightOunces": 6,
        },
        "costPayer": "seller",
        "costAllocationReference": "support-return-postage:sup_1",
        "shipByDeadlineAt": "2027-01-07T12:00:00.000Z",
        "returnByDeadlineAt": "2027-01-23T12:00:00.000Z",
        "metadata": {
            "correlationRemedyId": "rmd_1",
            "causationId": "support-return-label:sup_1:request",
            "idempotencyKey": "support-return-label:sup_1",
            "policyVersion": "support-return-label-v1",
        },
        "requestedAt": AT,
    });
    let event = of(source()).request(AT).unwrap();
    assert_eq!(event, (REQUESTED, requested));
    let state = Return::started(&event).unwrap();
    assert!(state.known() && state.requested() && !state.labelled() && !state.failed());
    assert_eq!(of(source()).is_of(&state), Ok(true));
}

#[test]
fn the_seller_pays_for_its_own_fault_and_nothing_is_asked_for_an_unknown_flow() {
    for (flow, payer) in [
        ("product-not-as-described", "seller"),
        ("product-damaged", "seller"),
        ("wrong-product-received", "seller"),
        ("authenticity-concern", "seller"),
        ("return-request", "buyer"),
    ] {
        let case = case(flow);
        let directive = Directive::of(&case, source()).ok().unwrap();
        assert_eq!(directive.reservation()["costPayer"], payer, "{flow}");
    }
    assert_eq!(unready(&case("order-late"), source()), "flow-unsupported");
    let policy = include_str!("../../../../domain/support-return-label-policy.ts");
    assert_eq!(policy.matches("return \"seller\"").count(), 1);
    assert_eq!(
        policy.matches("\",\n").count() + policy.matches("\",\r\n").count(),
        4
    );
}

#[test]
fn a_return_goes_in_the_parcel_its_order_came_in() {
    let reserved = |packages: Value| {
        let source = Source {
            plan: plan(packages),
            ..source()
        };
        of(source).reservation()
    };
    let mut letter = parcel("letter");
    letter["mailpieceClass"] = "letter".into();
    letter["weightOunces"] = json!(1.2);
    let kept = reserved(json!([letter, parcel("priority-parcel")]));
    assert_eq!(kept["serviceLevel"], "usps_priority");
    assert_eq!(kept["package"]["lengthInches"], 9);
    let kept = reserved(json!([parcel("expedited-parcel")]));
    assert_eq!(kept["serviceLevel"], "usps_priority");
    let envelope = json!({
        "serviceLevel": "usps_ground_advantage",
        "costPayer": "seller",
        "costAllocationReference": "support-return-postage:sup_1",
        "package": {
            "lengthInches": 9.5, "widthInches": 4.125, "heightInches": 0.25, "weightOunces": 1.2,
        },
    });
    assert_eq!(reserved(json!([letter])), envelope);
}

#[test]
fn a_case_that_lacks_something_waits_for_it() {
    let without = |change: fn(&mut Source)| {
        let mut source = source();
        change(&mut source);
        unready(&DAMAGED, source)
    };
    assert_eq!(without(|_| {}), "ready");
    assert_eq!(without(|s| s.plan = None), "package-missing");
    assert_eq!(without(|s| s.plan = plan(json!([]))), "package-missing");
    assert_eq!(
        without(|s| s.origin["line1"] = " ".into()),
        "address-unreadable"
    );
    assert_eq!(
        without(|s| s.destination = Value::Null),
        "address-unreadable"
    );
    let unresolved = Case {
        ship_by: None,
        ..DAMAGED
    };
    assert_eq!(unready(&unresolved, source()), "case-unreadable");
    let unnamed = Case {
        support: "sup_",
        ..DAMAGED
    };
    assert_eq!(unready(&unnamed, source()), "case-unreadable");
    assert_eq!(return_id(" sup_7 "), Ok("rsh_7".into()));
    assert_eq!(remedy_id("7"), Ok("rmd_7".into()));
}

#[test]
fn only_the_case_s_own_remedy_and_lines_authorize_a_return() {
    let authorized = |change: fn(&mut Source)| {
        let mut source = source();
        change(&mut source);
        of(source).authorized()
    };
    assert!(authorized(|_| {}));
    assert!(!authorized(|s| s.remedy = None));
    assert!(!authorized(
        |s| s.remedy = Some(("sup_2".into(), "return-to-seller".into()))
    ));
    assert!(!authorized(
        |s| s.remedy = Some(("sup_1".into(), "no-return".into()))
    ));
    assert!(!authorized(|s| s.lines = json!([])));
    assert!(!authorized(|s| s.lines = json!(["oli_1", " "])));
    assert!(!authorized(|s| s.lines = json!(["oli_1", "oli_1"])));
}

#[test]
fn a_return_of_another_case_is_not_this_one_s() {
    let (kind, request) = of(source()).request(AT).unwrap();
    let is_of = |change: &dyn Fn(&mut Value), source: Source| {
        let mut request = request.clone();
        change(&mut request);
        of(source).is_of(&Return::started(&(kind, request)).unwrap())
    };
    for field in [
        "remedyId",
        "supportRequestId",
        "orderId",
        "outboundShipmentId",
    ] {
        let other = |request: &mut Value| request[field] = "other".into();
        assert_eq!(is_of(&other, source()), Ok(false), "{field}");
    }
    let lines =
        |lines: Value| move |request: &mut Value| request["affectedOrderLineIds"] = lines.clone();
    assert_eq!(is_of(&lines(json!(["oli_1"])), source()), Ok(false));
    assert_eq!(
        is_of(&lines(json!(["oli_1", "oli_3"])), source()),
        Ok(false)
    );
    assert_eq!(is_of(&lines(json!("oli_1")), source()), Err(Refused));
    // One from before its lines were recorded must be authorized again.
    assert_eq!(is_of(&lines(json!([])), source()), Ok(true));
    let unauthorized = Source {
        remedy: None,
        ..source()
    };
    assert_eq!(is_of(&lines(json!([])), unauthorized), Ok(false));
}

#[test]
fn a_request_the_incumbent_refuses_is_refused() {
    let refused = |change: fn(&mut Source)| {
        let mut source = source();
        change(&mut source);
        of(source).request(AT) == Err(Refused)
    };
    assert!(refused(|s| s.lines = json!(["oli_1", " oli_1 "])));
    assert!(refused(|s| s.seller = " ".into()));
    assert!(refused(
        |s| s.plan = plan(json!([{ "mailpieceClass": "parcel" }]))
    ));
    assert!(refused(|s| {
        let mut flat = parcel("ground-parcel");
        flat["heightInches"] = 0.into();
        s.plan = plan(json!([flat]));
    }));
}

#[test]
fn a_failed_purchase_is_told_to_its_return() {
    let failed = json!({
        "returnShipmentId": "rsh_1",
        "failureReason": "provider-error",
        "failureDetail": "It failed.",
        "postageProviderName": "easypost",
        "postageProviderMode": "test",
        "metadata": {
            "correlationRemedyId": "rmd_1",
            "causationId": "support-return-label:sup_1:label-failure:provider-error",
            "idempotencyKey": "support-return-label:sup_1",
            "policyVersion": "support-return-label-v1",
        },
        "failedAt": AT,
    });
    let event = of(source()).failed(PROVIDER_ERROR, " It failed. ", "test", AT);
    assert_eq!(event, (LABEL_FAILED, failed));
    let mut state = Return::started(&of(source()).request(AT).unwrap()).unwrap();
    state.apply(event.0, &event.1).unwrap();
    assert!(state.failed() && state.requested());
}

#[test]
fn a_ready_label_names_the_case_s_own_policy() {
    let names = of(source()).marks();
    let bought = Bought {
        shipment_id: "shp_1".into(),
        label_id: "pl_1".into(),
        tracking: "9400".into(),
    };
    let sold = Sold {
        bought: &bought,
        carrier: "USPS",
        document_url: "https://a.test/1.pdf",
        mode: "test",
        amount_cents: None,
        currency: "USD",
    };
    let (_, payload) = read([]).attach(&marks(&names), &sold, AT).unwrap();
    let metadata = json!({
        "correlationRemedyId": "rem_1",
        "causationId": "support-return-label:sup_1:label-ready",
        "idempotencyKey": "support-return-label:sup_1",
        "policyVersion": "support-return-label-v1",
    });
    assert_eq!(payload["metadata"], metadata);
    assert!(read([ready()]).labelled());
}

#[test]
fn the_reasons_and_words_are_the_incumbent_s() {
    let common = include_str!("../../../../domain/common.ts");
    for reason in [
        UNLINKED,
        CONFLICT,
        ENDED,
        UNSUPPORTED,
        REJECTED,
        PROVIDER_ERROR,
    ] {
        assert!(common.contains(&format!("\"{reason}\"")), "{reason}");
    }
    let worker = include_str!("../../../support-return-label-work.ts");
    assert!(worker.contains(&format!("reason: \"{CANCELLED}\"")));
    let flow = include_str!("../../../support-return-label-workflow.ts");
    for words in [
        "policyVersion: \"support-return-label-v1\"",
        "snapshotVersion: \"outbound-shipment-origin-v1\"",
        "`support-return-postage:${input.supportRequestId}`",
        "`support-return-label:${input.supportRequestId}`",
        "addDays(input.resolution.resolvedAt, 14)",
        "addDays(input.resolution.resolvedAt, 30)",
        "=== \"letter\" ? 9.5 :",
        "=== \"letter\" ? 4.125 :",
        "=== \"letter\" ? 0.25 :",
    ] {
        assert!(flow.contains(words), "{words}");
    }
}

#[cfg(feature = "native-postgres")]
mod sql {
    use super::*;
    use crate::postgres::support::*;
    use chase_sets_easypost::{
        Error as Carrier, LIMIT, Order, PURCHASE_LIMIT, REFUND_REQUESTS, Refusal, Unsold,
    };

    #[test]
    fn the_carrier_is_asked_for_the_return_that_was_recorded() {
        let directive = of(source());
        let state = Return::started(&directive.request(AT).unwrap()).unwrap();
        let order = directive.order(&state);
        assert_eq!(order["sender"]["name"], "Buyer");
        assert_eq!(order["recipient"]["name"], "Seller");
        assert_eq!(order["package"]["mailpieceClass"], "parcel");
        assert_eq!(order["serviceLevel"], "usps_ground_advantage");
        assert!(Order::read("return-shipment:rsh_1:purchase-label", &order).is_some());
        assert!(Order::read("k", &directive.order(&read([]))).is_none());
    }

    #[test]
    fn only_a_purchase_that_surely_bought_nothing_is_final() {
        let before = |error| {
            unsold(&Unsold::Nothing(Refusal {
                error,
                name: Refusal::PROVIDER,
                message: String::new(),
            }))
        };
        assert_eq!(before(Carrier::NoRate).unwrap().0, UNSUPPORTED);
        assert_eq!(before(Carrier::OtherMode).unwrap().0, REJECTED);
        for status in [400, 401, 402, 404, 422, 429, 499] {
            let refused = Carrier::Refused(status);
            assert_eq!(before(refused).unwrap().0, PROVIDER_ERROR, "{status}");
            assert!(unsold(&Unsold::Unknown(refused)).is_none(), "{status}");
        }
        for unknown in [
            Carrier::Refused(408),
            Carrier::Refused(302),
            Carrier::Refused(500),
            Carrier::Refused(503),
            Carrier::Unreachable,
            Carrier::Unreadable,
        ] {
            assert!(before(unknown).is_none(), "{unknown:?}");
            assert!(unsold(&Unsold::Unknown(unknown)).is_none(), "{unknown:?}");
        }
    }

    #[test]
    fn what_the_carrier_said_is_kept_as_the_incumbent_keeps_it() {
        let purchase = include_str!("../../../label-purchase.ts");
        let answered = "The postage provider answered HTTP 503, and no label was found.";
        assert_eq!(unanswered(Carrier::Refused(503)), answered);
        assert!(purchase.contains(&answered.replace("HTTP 503", "${answer}")));
        assert!(purchase.contains("status && `HTTP ${status}`"));
        for silent in [Carrier::Unreachable, Carrier::Unreadable] {
            assert!(purchase.contains(&format!("\"{}\"", unanswered(silent))));
        }
    }

    #[test]
    fn a_pass_leaves_time_to_record_what_the_carrier_answered() {
        let schedule = SupportLabels::SCHEDULE;
        assert!(schedule.valid() && STARTING < ASKING);
        let asked = PURCHASE_LIMIT.max(LIMIT * REFUND_REQUESTS);
        let statements = std::time::Duration::from_secs(schedule.statement_seconds.get().into());
        assert!(ASKING + asked + statements * 7 <= schedule.pass_timeout);
        let worker = include_str!("../../../../../../support/runtime-support/worker-jobs.ts");
        assert!(worker.contains(&format!("\"{}\", 5_000,", schedule.name)));
    }

    #[test]
    fn another_turn_comes_after_1_2_4_and_up_to_60_minutes() {
        let waits: Vec<_> = (0..=9).map(wait).collect();
        assert_eq!(waits, [1, 1, 2, 4, 8, 16, 32, 60, 60, 60]);
        assert_eq!(wait(i32::MAX), 60);
    }

    #[test]
    fn the_work_statements_are_the_incumbent_s() {
        let work = include_str!("../../../../read-model/support-return-label-work.ts")
            .replace("\r\n", "\n");
        for sql in [FINISH, POSTPONE] {
            assert!(work.contains(sql), "{sql}");
        }
        let operations = include_str!("../../../../read-model/label-operations.ts");
        assert!(operations.replace("\r\n", "\n").contains(UNANSWERED));
        let (claim, _) = CLAIM.split_once("RETURNING").unwrap();
        assert!(work.contains(claim), "{claim}");
        let flow = include_str!("../../../support-return-label-workflow.ts").replace("\r\n", "\n");
        let (_, matching) = SOURCE.split_once("WHERE source").unwrap();
        assert!(flow.contains(matching), "{matching}");
    }

    #[test]
    fn a_fact_s_context_is_kept_and_an_unreadable_one_is_not_guessed() {
        let mut stored = json!({
            "tenantId": "tnt_1",
            "audit": { "performedByUserId": "usr_1", "forAccountId": "acc_1" },
        });
        let kept = context(&stored).unwrap();
        assert_eq!(kept.audit.tenant_id, "tnt_1");
        assert_eq!(kept.audit.performed_by_user_id, "usr_1");
        assert_eq!(kept.audit.for_account_id, "acc_1");
        assert_eq!((kept.trace_id, kept.trace_state), (None, None));
        stored["trace"] = json!({ "traceId": "t", "spanId": "s", "traceState": "a=b" });
        let kept = context(&stored).unwrap();
        assert_eq!(
            (kept.trace_id.as_deref(), kept.span_id.as_deref()),
            (Some("t"), Some("s"))
        );
        assert_eq!(
            (kept.parent_span_id, kept.trace_state.as_deref()),
            (None, Some("a=b"))
        );
        stored["audit"]["forAccountId"] = Value::Null;
        assert!(context(&stored).is_none());
        assert!(context(&json!([])).is_none());
    }
}

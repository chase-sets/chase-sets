use super::*;

mod scan;
mod support;

const AT: &str = "2026-12-24T12:00:00.000Z";
const KEY: &str = "return-shipment:rsh_1:void-label";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "fulfillment.return-shipment-rsh_1".into(),
        version: 1,
        position: 1,
        kind: format!("fulfillment.return-shipment.{kind}"),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn requested(policy: Value) -> Fact {
    let payload = json!({
        "returnShipmentId": "rsh_1",
        "remedyId": "rem_1",
        "metadata": { "policyVersion": policy },
    });
    fact("requested.v2", payload)
}

fn ready() -> Fact {
    let payload = json!({
        "postageProviderName": PROVIDER,
        "postageProviderMode": "production",
        "postageProviderShipmentId": "shp_1",
        "postageProviderLabelId": "pl_1",
        "trackingIdentifier": "9400 1 ab",
    });
    fact("label-ready.v1", payload)
}

fn read<const N: usize>(then: [Fact; N]) -> Return {
    let mut history = vec![requested(json!(" returns-3 "))];
    history.extend(then);
    Return::read(&history).unwrap()
}

fn moved(kind: &str) -> Fact {
    fact(kind, json!({}))
}

fn void(state: &Return) -> Result<Option<Event>, Refused> {
    state.void(KEY, LAPSED, "submitted", Some(" shp_1 "), AT)
}

#[test]
fn a_waiting_return_is_voided_and_expired_as_the_incumbent_does() {
    let state = read([ready()]);
    assert!(state.waiting() && !state.requested());
    let label = state.bought().unwrap();
    assert_eq!(
        (&*label.shipment_id, &*label.label_id, &*label.tracking),
        ("shp_1", "pl_1", "9400 1 ab")
    );
    assert_eq!(state.account(), (Some(PROVIDER), Some("production")));
    let voided = json!({
        "returnShipmentId": "rsh_1",
        "refundStatus": "submitted",
        "refundReference": "shp_1",
        "reason": "return-shipping-window-lapsed",
        "metadata": {
            "correlationRemedyId": "rem_1",
            "causationId": "return-shipment:rsh_1:void-label:void",
            "idempotencyKey": KEY,
            "policyVersion": "returns-3",
        },
        "voidedAt": AT,
    });
    assert_eq!(void(&state), Ok(Some((LABEL_VOIDED, voided))));
    let expired = json!({
        "returnShipmentId": "rsh_1",
        "reason": "return-shipping-window-lapsed",
        "metadata": {
            "correlationRemedyId": "rem_1",
            "causationId": "return-shipment:rsh_1:deadline-sweep",
            "idempotencyKey": "return-shipment:rsh_1:expire",
            "policyVersion": "returns-3",
        },
        "expiredAt": AT,
    });
    assert_eq!(state.expire("rsh_1", AT), Ok((EXPIRED, expired)));
}

#[test]
fn a_return_waits_until_its_parcel_moves_or_it_ends() {
    for (kind, waits) in [
        ("label-voided.v1", true),
        ("label-purchase-failed.v1", true),
        ("exception-raised.v1", true),
        ("duplicate-intake-scan-observed.v1", true),
        ("facility-intake-corrected.v1", true),
        ("carrier-accepted.v1", false),
        ("in-transit-recorded.v1", false),
        ("delivered.v1", false),
        ("facility-intake-completed.v1", false),
        ("cancelled.v1", false),
        ("expired.v1", false),
    ] {
        let state = read([ready(), moved(kind)]);
        assert_eq!(state.waiting(), waits, "{kind}");
        assert_eq!(state.expire("rsh_1", AT).is_ok(), waits, "{kind}");
    }
    assert!(!Return::default().waiting());
    let unknown = [requested(json!("p")), moved("repainted.v1")];
    assert_eq!(Return::read(&unknown), Err(Refused));
}

#[test]
fn only_a_label_that_stands_is_voided() {
    // Never bought, not bought, voided before, or without all its ids.
    assert_eq!(read([]).bought(), None);
    assert_eq!(void(&read([])), Err(Refused));
    let failed = read([moved("label-purchase-failed.v1")]);
    assert_eq!((failed.bought(), failed.requested()), (None, true));
    let voided = read([ready(), moved("label-voided.v1")]);
    assert_eq!((voided.bought(), void(&voided)), (None, Ok(None)));
    for missing in [
        "postageProviderShipmentId",
        "postageProviderLabelId",
        "trackingIdentifier",
    ] {
        for value in [Value::Null, json!("")] {
            let mut label = ready();
            label.payload[missing] = value;
            let state = read([label]);
            assert_eq!((state.bought(), state.waiting()), (None, true));
        }
    }
    // With the carrier it may still be refunded, but the return must go on.
    assert_eq!(
        void(&read([ready(), moved("carrier-accepted.v1")])),
        Err(Refused)
    );
    assert!(
        void(&read([ready(), moved("cancelled.v1")]))
            .unwrap()
            .is_some()
    );
}

#[test]
fn a_found_label_is_attached_to_a_return_that_still_wants_one() {
    let bought = Bought {
        shipment_id: "shp_1".into(),
        label_id: "pl_1".into(),
        tracking: " 9400 ".into(),
    };
    let sold = Sold {
        bought: &bought,
        carrier: "USPS",
        document_url: "https://a.test/1.pdf",
        mode: "test",
        amount_cents: Some(529),
        currency: "USD",
    };
    let marks = Marks {
        causation: "return-shipment:rsh_1:purchase-label:recover",
        key: "key-1",
        policy: None,
    };
    let attach = |state: &Return, sold: &Sold<'_>| state.attach(&marks, sold, AT);
    let attached = json!({
        "returnShipmentId": "rsh_1",
        "carrierName": "USPS",
        "trackingIdentifier": "9400",
        "labelProviderReference": "pl_1",
        "labelDocumentUrl": "https://a.test/1.pdf",
        "postageProviderName": "easypost",
        "postageProviderMode": "test",
        "postageProviderShipmentId": "shp_1",
        "postageProviderLabelId": "pl_1",
        "postageAmountCents": 529,
        "estimatedPostageAmountCents": null,
        "postageCurrency": "USD",
        "metadata": {
            "correlationRemedyId": "rem_1",
            "causationId": "return-shipment:rsh_1:purchase-label:recover",
            "idempotencyKey": "key-1",
            "policyVersion": "returns-3",
        },
        "readyAt": AT,
    });
    assert_eq!(attach(&read([]), &sold), Ok((LABEL_READY, attached)));
    let unpriced = Sold {
        amount_cents: None,
        currency: " ",
        ..sold.clone()
    };
    let (_, payload) = attach(&read([]), &unpriced).unwrap();
    assert!(payload["postageAmountCents"].is_null() && payload["postageCurrency"].is_null());
    let blank = Sold {
        carrier: " ",
        ..sold.clone()
    };
    assert_eq!(attach(&read([]), &blank), Err(Refused));
    assert_eq!(attach(&read([ready()]), &sold), Err(Refused));
}

#[test]
fn a_return_knows_the_label_it_has_or_gave_up() {
    let label = |shipment_id: &str, label_id: &str, tracking: &str| Bought {
        shipment_id: shipment_id.into(),
        label_id: label_id.into(),
        tracking: tracking.into(),
    };
    for (known, label) in [
        (true, label("shp_1", "pl_2", "2")),
        (true, label("shp_2", "pl_1", "2")),
        (true, label("shp_2", "pl_2", " 94001AB\u{a0}")),
        (false, label("shp_2", "pl_2", "9400")),
        (false, label("shp_2", "pl_2", " ")),
    ] {
        for then in [
            vec![],
            vec![moved("label-voided.v1"), moved("cancelled.v1")],
        ] {
            let mut history = vec![requested(json!("p")), ready()];
            history.extend(then);
            let state = Return::read(&history).unwrap();
            assert_eq!(state.knows(&label), known, "{label:?}");
        }
        assert!(!read([]).knows(&label));
    }
    // Nothing is no code, on either side.
    let mut uncoded = ready();
    uncoded.payload["trackingIdentifier"] = Value::Null;
    assert!(!read([uncoded]).knows(&label("shp_2", "pl_2", " ")));
}

#[test]
fn support_is_told_once_why_a_label_may_stay_paid_for() {
    let marks = Marks {
        causation: "return-shipment:rsh_1:void-unused-label:shp_2:why",
        key: "return-shipment:rsh_1:void-unused-label:shp_2",
        policy: None,
    };
    let tell = |state: &Return, why| state.unsettled(why, &marks, (" easypost ", "test"), AT);
    let every = [
        Unsettled::Refused,
        Unsettled::AccountChanged,
        Unsettled::Unconfirmed,
    ];
    for why in every {
        let ended = read([moved("cancelled.v1")]);
        let told = json!({
            "returnShipmentId": "rsh_1",
            "failureReason": why.reason(),
            "failureDetail": why.detail(),
            "postageProviderName": "easypost",
            "postageProviderMode": "test",
            "metadata": {
                "correlationRemedyId": "rem_1",
                "causationId": "return-shipment:rsh_1:void-unused-label:shp_2:why",
                "idempotencyKey": "return-shipment:rsh_1:void-unused-label:shp_2",
                "policyVersion": "returns-3",
            },
            "failedAt": AT,
        });
        let event = tell(&ended, why).unwrap().unwrap();
        assert_eq!(event, (LABEL_FAILED, told));
        // It says it once, and another reason after it.
        let mut state = ended;
        state.apply(event.0, &event.1).unwrap();
        for other in every {
            assert_eq!(tell(&state, other).unwrap().is_none(), other == why);
        }
        // A return that awaits a label can still use this one.
        let waits = tell(&read([]), why);
        assert_eq!(waits.is_ok(), why == Unsettled::Unconfirmed);
        assert_eq!(tell(&Return::default(), why), Err(Refused));
        for own in [
            read([ready()]),
            read([ready(), moved("label-voided.v1"), moved("cancelled.v1")]),
        ] {
            assert!(!own.hears());
            assert_eq!(tell(&own, why), Ok(None));
        }
    }
    assert!(read([]).hears() && read([moved("expired.v1")]).hears());
    assert!(!Return::default().hears());
}

#[test]
fn a_request_names_its_policy_or_takes_the_default_and_must_name_its_remedy() {
    let policy = |policy: Value| {
        let state = Return::read(&[requested(policy)])?;
        let (_, payload) = state.expire("rsh_1", AT)?;
        Ok(payload["metadata"]["policyVersion"].clone())
    };
    assert_eq!(policy(Value::Null), Ok(json!(POLICY)));
    assert_eq!(policy(json!(" ")), Err(Refused));
    assert_eq!(policy(json!(3)), Err(Refused));
    for missing in ["returnShipmentId", "remedyId"] {
        let mut request = requested(json!("p"));
        request.payload[missing] = Value::Null;
        let state = Return::read(&[request]).unwrap();
        assert_eq!(state.expire("rsh_1", AT), Err(Refused));
    }
    let mut request = requested(json!("p"));
    request.payload["metadata"] = Value::Null;
    assert_eq!(Return::read(&[request]), Err(Refused));
}

#[test]
fn the_facts_and_words_are_the_incumbent_s() {
    let domain = include_str!("../../../domain/domain.ts").replace("\r\n", "\n");
    for kind in [REQUESTED, LABEL_FAILED, LABEL_READY, LABEL_VOIDED, EXPIRED] {
        assert!(domain.contains(&format!("type: \"{kind}\",")), "{kind}");
    }
    // Every fact the incumbent evolves a return with is one this reads.
    let evolver = domain.split("evolveReturnShipment:").nth(1).unwrap();
    let kinds: Vec<_> = evolver
        .split("case \"")
        .skip(1)
        .map(|rest| rest.split('"').next().unwrap())
        .collect();
    assert_eq!(kinds.len(), 14);
    for kind in kinds {
        let payload = requested(json!("p")).payload;
        assert!(Return::default().apply(kind, &payload).is_ok(), "{kind}");
    }
    let runtime = include_str!("../../runtime.ts");
    assert_eq!(
        runtime.matches(&format!("reason: \"{LAPSED}\",")).count(),
        1
    );
    assert!(runtime.contains(&format!("policyVersion ?? \"{POLICY}\"")));
    let purchase = include_str!("../../label-purchase.ts");
    assert_eq!(
        purchase
            .matches(&format!("policyVersion ?? \"{POLICY}\""))
            .count(),
        2
    );
    let common = include_str!("../../../domain/common.ts");
    for why in [
        Unsettled::Refused,
        Unsettled::AccountChanged,
        Unsettled::Unconfirmed,
    ] {
        assert!(common.contains(&format!("\"{}\"", why.reason())), "{why:?}");
        let (_, detail) = purchase
            .split_once(&format!("  \"{}\":", why.reason()))
            .unwrap();
        let detail = detail.trim_start();
        assert!(
            detail.starts_with(&format!("\"{}\",", why.detail())),
            "{why:?}"
        );
    }
}

#[cfg(feature = "native-postgres")]
mod sql {
    use crate::postgres::*;

    /// The statements are the incumbent's own but for the casts that carry a time or
    /// JSON as text.
    #[test]
    fn the_statements_are_the_incumbent_s() {
        let operations =
            include_str!("../../../read-model/label-operations.ts").replace("\r\n", "\n");
        // Only the columns the void of an unused label is settled from are returned.
        let (open, _) = OPEN.rsplit_once("RETURNING").unwrap();
        let (claim, _) = CLAIM.split_once("RETURNING").unwrap();
        let since = |wait: &str| format!("$1::text::timestamptz - interval '{wait}'");
        let claim = claim
            .replace(&since("48 hours"), "$7")
            .replace(
                &format!("due.updated_at <= {}", since("5 minutes")),
                "$6::boolean AND due.updated_at <= $4",
            )
            .replace(
                &format!("due.updated_at <= {}", since("24 hours")),
                "$6::boolean AND due.updated_at <= $5",
            );
        let answer = ANSWER
            .replace("$2::text::timestamptz", "$2")
            .replace("::text::timestamptz", "::timestamptz");
        assert!(operations.contains(&answer), "{answer}");
        for sql in [RESERVE, SUCCEEDED, PROVIDER_SUCCEEDED, FAILED, open, &claim] {
            let untyped = sql
                .replace("::text::timestamptz", "")
                .replace("::text::jsonb", "::jsonb");
            assert!(operations.contains(&untyped), "{untyped}");
        }
        let queries = include_str!("../../../read-model/queries.ts").replace("\r\n", "\n");
        assert!(queries.contains(&LAPSED_RETURNS.replace("::text::", "::")));
        let (_, stale) = STALE_PURCHASES.split_once("FROM").unwrap();
        let stale = stale
            .replace("$1::text::timestamptz - interval '5 minutes'", "$1")
            .replace(
                "operation_kind = 'purchase-label'",
                "($3::text IS NULL OR operation_kind = $3)",
            );
        assert!(operations.contains(&stale), "{stale}");
        assert!(STALE_PURCHASES.contains("- interval '30 minutes'"));
        let purchase = include_str!("../../label-purchase.ts");
        assert!(purchase.contains("const unknownPurchaseWaitMs = 30 * 60 * 1000;"));
        assert!(STALE_PURCHASES.contains("- interval '48 hours'"));
        assert!(purchase.contains("const undecidedRefundWaitMs = 24 * 60 * 60 * 1000;"));
        assert!(purchase.contains("const replacedAccountWaitMs = 48 * 60 * 60 * 1000;"));
    }

    #[test]
    fn the_words_kept_with_an_operation_are_the_incumbent_s() {
        let purchase = include_str!("../../label-purchase.ts");
        for why in [VOID_FAILED, VOID_REJECTED, NOT_PURCHASED, ELSEWHERE] {
            assert!(purchase.contains(&format!("\"{why}\"")), "{why}");
        }
        for id in [
            "tnt_fulfillment",
            "usr_fulfillment_system",
            "acc_fulfillment_system",
        ] {
            assert!(purchase.contains(&format!("\"{id}\" as never")), "{id}");
        }
    }

    #[test]
    fn the_schedules_are_the_incumbent_s_and_leave_time_to_record_the_last_refund() {
        let worker = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
        for schedule in [DeadlineSweep::SCHEDULE, PurchaseReconciliation::SCHEDULE] {
            assert!(schedule.valid());
            assert!(
                worker.contains(&format!("\"{}\", 5 * 60 * 1000,", schedule.name))
                    || worker.contains(&format!("\"{}\",\n        5 * 60 * 1000,", schedule.name))
                    || worker
                        .contains(&format!("\"{}\",\r\n        5 * 60 * 1000,", schedule.name))
            );
            for requests in [
                chase_sets_easypost::REFUND_REQUESTS,
                chase_sets_easypost::PURCHASED_REQUESTS,
            ] {
                let longest = STARTING + chase_sets_easypost::LIMIT * requests;
                assert!(longest < schedule.pass_timeout);
            }
        }
        assert!(worker.contains("staleAfterMs: 5 * 60 * 1000,"));
    }
}

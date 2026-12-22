use super::outcomes::*;
use super::*;
use chase_sets_projection_runner::Fact;
use serde_json::{Value, json};

const RECORDED: &str = "2026-12-01T00:00:01.000Z";
const OCCURRED: &str = "2026-12-01T00:00:00.000Z";
const AT: &str = "2026-11-30T12:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "source.stream-1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: RECORDED.into(),
        occurred_at: OCCURRED.into(),
        trace_id: None,
    }
}

fn planned(kind: &str, payload: Value) -> Result<Option<Outcome>, Stop> {
    plan(&fact(kind, payload))
}

/// The insert's binds for the fact, `None` for an absent row.
fn row(kind: &str, payload: Value) -> Option<Vec<Option<String>>> {
    let outcome = planned(kind, payload).unwrap()?;
    Some(outcome.binds("usr_actor".into(), "acc_audit".into()).into())
}

fn key(kind: &str, payload: Value) -> String {
    row(kind, payload).unwrap()[0].clone().unwrap()
}

/// `values` with the actor every row carries, and its method and reason.
fn expected(values: [&str; 8], rest: [Option<&str>; 2]) -> Option<Vec<Option<String>>> {
    let text = |value: &str| Some(value.to_owned());
    let mut row: Vec<_> = values.into_iter().map(text).collect();
    row.extend([text("evt_1"), text("usr_actor")]);
    row.extend(rest.map(|value| value.map(str::to_owned)));
    Some(row)
}

#[test]
fn each_outcome_binds_its_incumbent_row() {
    for (kind, payload, values, rest) in [
        (
            SESSION_STARTED,
            json!({ "sessionId": "ses_1", "accountId": "acc_1", "authenticationMethod": "passkey" }),
            [
                "auth:authentication:ses_1",
                "authentication.completed",
                "auth",
                "acc_1",
                "account",
                "session",
                "ses_1",
                RECORDED,
            ],
            [Some("passkey"), None],
        ),
        (
            REGISTRATION_COMPLETED,
            json!({ "accountId": "acc_1" }),
            [
                "identity:registration:acc_1",
                "registration.completed",
                "identity",
                "acc_1",
                "account",
                "account",
                "acc_1",
                RECORDED,
            ],
            [None, None],
        ),
        (
            ONBOARDING_COMPLETED,
            json!({ "accountId": "acc_1", "userId": "usr_1", "onboardingPath": "guest-account" }),
            [
                "identity:onboarding:guest-account:acc_1:usr_1",
                "onboarding.completed",
                "identity",
                "acc_1",
                "account",
                "account",
                "acc_1",
                RECORDED,
            ],
            [None, None],
        ),
        (
            ONBOARDING_COMPLETED,
            json!({ "accountId": "acc_1", "userId": "usr_1", "onboardingPath": "invitation", "invitationId": "ivt_1" }),
            [
                "identity:onboarding:invitation:ivt_1:usr_1",
                "onboarding.completed",
                "identity",
                "acc_1",
                "account",
                "invitation",
                "ivt_1",
                RECORDED,
            ],
            [None, None],
        ),
        (
            SEARCH_STARTED,
            json!({ "accountId": "acc_1", "sessionId": "ses_1" }),
            [
                "discovery:search-session:ses_1",
                "discovery.search-completed",
                "discovery",
                "acc_1",
                "account",
                "session",
                "ses_1",
                RECORDED,
            ],
            [None, None],
        ),
        (
            SHIPMENT_DELIVERED,
            json!({ "orderId": "ord_1", "buyerAccountId": "acc_1", "deliveredAt": AT }),
            [
                "order:ord_1:delivered",
                "order.delivered",
                "fulfillment",
                "acc_1",
                "buyer",
                "order",
                "ord_1",
                AT,
            ],
            [None, None],
        ),
        (
            PAYMENT_CAPTURED,
            json!({ "paymentId": "pay_1", "buyerAccountId": "acc_1", "capturedAt": AT, "sourceContext": null }),
            [
                "payment:pay_1:checkout.completed",
                "checkout.completed",
                "checkout",
                "acc_1",
                "buyer",
                "payment",
                "pay_1",
                AT,
            ],
            [None, None],
        ),
        (
            PAYMENT_CAPTURED,
            json!({ "paymentId": "pay_1", "buyerAccountId": "acc_1", "capturedAt": AT, "sourceContext": "checkout-recovery" }),
            [
                "payment:pay_1:checkout.recovered",
                "checkout.recovered",
                "checkout",
                "acc_1",
                "buyer",
                "payment",
                "pay_1",
                AT,
            ],
            [None, None],
        ),
        (
            PAYOUT_COMPLETED,
            json!({ "payoutId": "po_1", "accountId": "acc_1", "completedAt": AT }),
            [
                "settlement:payout.completed:po_1",
                "payout.completed",
                "settlement",
                "acc_1",
                "seller",
                "payout",
                "po_1",
                AT,
            ],
            [None, None],
        ),
        (
            SUPPORT_RESOLVED,
            json!({ "supportRequestId": "sr_1", "buyerAccountId": "acc_1", "flowType": "order-issue", "resolution": { "resolvedAt": AT } }),
            [
                "support-request:sr_1:resolved",
                "support.request-resolved",
                "platform-operations",
                "acc_1",
                "buyer",
                "support-request",
                "sr_1",
                AT,
            ],
            [None, None],
        ),
        (
            SUPPORT_RESOLVED,
            json!({ "supportRequestId": "sr_1", "buyerAccountId": "acc_1", "flowType": "return-request", "resolution": { "resolvedAt": AT } }),
            [
                "support-request:sr_1:resolved",
                "return.resolved",
                "platform-operations",
                "acc_1",
                "buyer",
                "return",
                "sr_1",
                AT,
            ],
            [None, None],
        ),
        (
            LISTING_PUBLISHED,
            json!({ "listingId": "lst_1", "sellerAccountId": "acc_1", "publishedAt": AT }),
            [
                "marketplace:listing.published:lst_1",
                "listing.published",
                "marketplace",
                "acc_1",
                "seller",
                "listing",
                "lst_1",
                AT,
            ],
            [None, None],
        ),
        (
            OFFER_ACCEPTED,
            json!({ "offerId": "off_1", "sellerAccountId": "acc_1", "acceptedAt": AT }),
            [
                "marketplace:offer.accepted:off_1",
                "offer.accepted",
                "marketplace",
                "acc_1",
                "seller",
                "offer",
                "off_1",
                AT,
            ],
            [None, None],
        ),
        (
            REVIEW_SUBMITTED,
            json!({ "reviewId": "rev_1", "authorAccountId": "acc_1", "authorRole": "buyer", "submittedAt": AT }),
            [
                "review:rev_1:received",
                "reputation.review-received",
                "marketplace",
                "acc_1",
                "buyer",
                "review",
                "rev_1",
                AT,
            ],
            [None, None],
        ),
        (
            ITEM_CREATED,
            json!({ "itemId": "inv_1", "accountId": "acc_1", "reasonCode": "ignored" }),
            [
                "inventory:item.adjusted:evt_1",
                "inventory.item-adjusted",
                "inventory",
                "acc_1",
                "seller",
                "inventory-item",
                "inv_1",
                OCCURRED,
            ],
            [None, None],
        ),
        (
            ITEM_ADJUSTED,
            json!({ "itemId": "inv_1", "accountId": "ignored", "reasonCode": "intake" }),
            [
                "inventory:item.adjusted:evt_1",
                "inventory.item-adjusted",
                "inventory",
                "acc_audit",
                "seller",
                "inventory-item",
                "inv_1",
                OCCURRED,
            ],
            [None, Some("intake")],
        ),
    ] {
        assert_eq!(row(kind, payload), expected(values, rest), "{kind}");
    }
}

#[test]
fn keys_and_binds_read_members_as_javascript_does() {
    for (session, text, bound) in [
        (json!({}), "undefined", None),
        (json!({ "sessionId": null }), "null", None),
        (json!({ "sessionId": 1e21 }), "1e+21", Some("1e+21")),
        (json!({ "sessionId": true }), "true", Some("true")),
        (json!({ "sessionId": "" }), "", Some("")),
    ] {
        let row = row(SESSION_STARTED, session).unwrap();
        assert_eq!(row[0], Some(format!("auth:authentication:{text}")));
        assert_eq!(row[6].as_deref(), bound);
        assert_eq!((&row[3], &row[10]), (&None, &None));
    }
    for refused in [json!(["ses_1"]), json!({ "id": 1 })] {
        assert_eq!(
            planned(SESSION_STARTED, json!({ "sessionId": refused })),
            Err(Stop::Coercion("sessionId"))
        );
        assert_eq!(
            planned(ITEM_ADJUSTED, json!({ "reasonCode": refused })),
            Err(Stop::Coercion("reasonCode"))
        );
    }
    // An item's creation does not read a reason.
    assert!(row(ITEM_CREATED, json!({ "reasonCode": [] })).is_some());
}

#[test]
fn onboardings_key_and_entity_choose_separately() {
    let onboarding = |path: Value, invitation: Value| {
        row(
            ONBOARDING_COMPLETED,
            json!({ "accountId": "acc_1", "userId": "usr_1", "onboardingPath": path, "invitationId": invitation }),
        )
        .map(|row| [0, 5, 6].map(|i| row[i].clone().unwrap()))
        .unwrap()
    };
    // The entity is the invitation whenever there is one, even an empty one.
    assert_eq!(
        onboarding(json!("guest-account"), json!("ivt_1")),
        [
            "identity:onboarding:guest-account:acc_1:usr_1",
            "account",
            "ivt_1"
        ]
    );
    assert_eq!(
        onboarding(json!("invitation"), json!("")),
        ["identity:onboarding:invitation::usr_1", "invitation", ""]
    );
    assert_eq!(
        onboarding(json!("invitation"), json!(null)),
        [
            "identity:onboarding:invitation:null:usr_1",
            "invitation",
            "acc_1"
        ]
    );
    assert_eq!(
        onboarding(json!(["invitation"]), json!(null)),
        [
            "identity:onboarding:guest-account:acc_1:usr_1",
            "account",
            "acc_1"
        ]
    );
}

#[test]
fn a_capture_without_its_own_source_context_records_nothing() {
    let captured = json!({ "paymentId": ["pay_1"], "capturedAt": AT });
    assert_eq!(planned(PAYMENT_CAPTURED, captured), Ok(None));
    for source in [json!("checkout"), json!(["checkout-recovery"]), json!(0)] {
        assert_eq!(
            key(
                PAYMENT_CAPTURED,
                json!({ "paymentId": "pay_1", "sourceContext": source })
            ),
            "payment:pay_1:checkout.completed"
        );
    }
}

#[test]
fn a_resolution_that_cannot_be_read_throws_first() {
    for resolution in [json!({}), json!({ "resolution": null })] {
        let mut data = resolution;
        data["supportRequestId"] = json!(["sr_1"]);
        assert_eq!(planned(SUPPORT_RESOLVED, data), Err(Stop::Poison));
    }
    // Any other value has no such member, so the time is NULL.
    for resolution in [json!("done"), json!(0), json!([AT]), json!({})] {
        let data = json!({ "supportRequestId": "sr_1", "resolution": resolution });
        assert_eq!(row(SUPPORT_RESOLVED, data).unwrap()[7], None);
    }
    assert_eq!(
        planned(
            SUPPORT_RESOLVED,
            json!({ "resolution": { "resolvedAt": {} } })
        ),
        Err(Stop::Coercion("resolvedAt"))
    );
}

fn legacy() -> Value {
    json!({
        "outcomeCode": "listing.published",
        "sourceContext": "marketplace",
        "subjectAccountId": "acc_legacy",
        "subjectKind": "seller",
        "subject": { "entityType": "listing", "entityId": " lst_legacy" },
        "outcomeOccurredAt": AT,
        "idempotencyKey": "legacy:lst_legacy",
    })
}

#[test]
fn a_legacy_listing_is_written_only_when_every_member_holds() {
    let embedded = |fact: Value| json!({ "listingId": "", "csatOutcomeFact": fact });
    let written = expected(
        [
            "legacy:lst_legacy",
            "listing.published",
            "marketplace",
            "acc_legacy",
            "seller",
            "listing",
            " lst_legacy",
            AT,
        ],
        [None, None],
    );
    assert_eq!(row(LISTING_PUBLISHED, embedded(legacy())), written);
    // Its own members win over an embedded fact, unless one of them is falsy.
    let mut own = embedded(legacy());
    own["listingId"] = json!("lst_1");
    own["sellerAccountId"] = json!("acc_1");
    own["publishedAt"] = json!(AT);
    assert_eq!(
        key(LISTING_PUBLISHED, own.clone()),
        "marketplace:listing.published:lst_1"
    );
    for falsy in [json!(null), json!(""), json!(0), json!(false)] {
        own["sellerAccountId"] = falsy;
        assert_eq!(row(LISTING_PUBLISHED, own.clone()), written);
    }
    own["sellerAccountId"] = json!([]);
    assert_eq!(
        planned(LISTING_PUBLISHED, own),
        Err(Stop::Coercion("sellerAccountId"))
    );

    for (name, value) in [
        ("outcomeCode", json!("listing.sold")),
        ("sourceContext", json!("checkout")),
        ("subjectKind", json!("buyer")),
        ("subjectAccountId", json!(" \u{feff}")),
        ("subjectAccountId", json!(7)),
        ("subject", json!({ "entityType": "offer", "entityId": "x" })),
        (
            "subject",
            json!({ "entityType": "listing", "entityId": "\n" }),
        ),
        ("subject", json!([{ "entityType": "listing" }])),
        ("idempotencyKey", json!("")),
        ("outcomeOccurredAt", json!("")),
        ("outcomeOccurredAt", json!(1796119200000i64)),
    ] {
        let mut fact = legacy();
        fact[name] = value;
        assert_eq!(
            planned(LISTING_PUBLISHED, embedded(fact)),
            Ok(None),
            "{name}"
        );
    }
    for fact in [json!(null), json!("x"), json!([legacy()])] {
        assert_eq!(planned(LISTING_PUBLISHED, embedded(fact)), Ok(None));
    }
    // A time this port cannot judge stalls, but only once it decides the row.
    let mut fact = legacy();
    fact["outcomeOccurredAt"] = json!("Dec 1, 2026");
    assert_eq!(
        planned(LISTING_PUBLISHED, embedded(fact.clone())),
        Err(Stop::Time)
    );
    fact["subjectKind"] = json!("buyer");
    assert_eq!(planned(LISTING_PUBLISHED, embedded(fact)), Ok(None));
}

#[test]
fn a_payload_that_is_not_an_object_stalls() {
    for kind in REPLAYS.iter().flat_map(|replay| replay.event_types) {
        assert_eq!(planned(kind, json!([])), Err(Stop::Data), "{kind}");
    }
}

fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

macro_rules! incumbent {
    ($($path:literal $length:literal $hash:literal;)+) => {
        [$(($path, include_str!(concat!("../../../", $path, "/outcome-fact-projection.ts")), $length, $hash)),+]
    };
}

/// The insert is the incumbent's text, and the ten files that build and bind
/// its rows are pinned, so a change to any fails until the port is revisited.
#[test]
fn the_insert_and_handlers_are_the_incumbent_text() {
    let files: [(&str, &str, usize, u64); 10] = incumbent! {
        "read-model" 1297 0x08fa_33c9_e483_c9cf;
        "integrations/auth" 1208 0xfc08_f34c_e56e_d089;
        "integrations/identity" 2211 0xca1c_b501_e81a_5b79;
        "integrations/discovery" 1224 0xa73a_4f94_8613_87aa;
        "integrations/fulfillment" 1204 0xecdc_6367_fcd3_1488;
        "integrations/payments" 1368 0xa60c_6dd8_1d22_046c;
        "integrations/settlement" 1206 0x4ac9_6c2b_2bbf_5063;
        "integrations/platform-operations" 1400 0xd00e_9a75_cad6_be82;
        "integrations/marketplace" 3987 0x2998_4103_eac2_da77;
        "integrations/inventory" 1915 0x1b37_2392_9cfc_3651;
    };
    let lf = |text: &str| text.replace("\r\n", "\n");
    assert_eq!(
        lf(files[0].1).matches(&format!("`{INSERT_SQL}`")).count(),
        1
    );
    for (path, text, length, hash) in files {
        let text = lf(text);
        assert_eq!(
            (text.len(), fnv(&text)),
            (length, hash),
            "{path} changed: revisit the port"
        );
    }
}

/// The replays are the incumbent subscriptions as Customer Feedback's worker
/// graph contract records them.
#[test]
fn the_replays_match_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let runners: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(runners.len(), REPLAYS.len());
    for ((s, replay), order) in runners.into_iter().zip(REPLAYS).zip(1..) {
        assert!(replay.valid());
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(
            s["checkpointBatchSize"],
            json!(replay.checkpoint_stride.get())
        );
        assert_eq!(s["order"], json!(order));
        assert!(matches!(replay.cascades, Cascades::Disabled));
        for unset in [
            "projectionCascadeChunkSize",
            "projectionTransactionTimeoutMs",
            "projectionStatementTimeoutMs",
            "streamPrefixes",
        ] {
            assert_eq!(s[unset], json!("<undefined>"), "{unset}");
        }
        assert_eq!(s["inlineApply"], json!(false));
        assert_eq!(s["eventTypes"], json!(replay.event_types));
        let mut handlers: Vec<&str> = s["handlers"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        handlers.sort_unstable();
        let mut types = replay.event_types.to_vec();
        types.sort_unstable();
        assert_eq!(handlers, types);
    }
}

/// `context.json` declares the group over its nine sources and one table,
/// truncated on reset, at the default revision and not awaited at bootstrap.
#[test]
fn the_context_declares_the_truncated_group() {
    let manifest: Value =
        serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let named = |list: &str| -> Vec<Value> {
        manifest[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g["projectionName"] == json!(PROJECTION))
            .cloned()
            .collect()
    };
    let groups = named("projectionGroups");
    let [group] = groups.as_slice() else {
        panic!("one csat outcome fact group");
    };
    assert_eq!(
        group["sourceContextNames"],
        json!(REPLAYS.map(|r| r.source))
    );
    assert!(group.get("optionalSourceContextNames").is_none());
    assert!(group.get("projectionRevision").is_none());
    assert_eq!(group["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(group["requiredDuringBootstrap"], json!(false));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    let subscriptions = named("eventSubscriptions");
    assert_eq!(subscriptions.len(), REPLAYS.len());
    for ((s, replay), order) in subscriptions.iter().zip(REPLAYS).zip(1..) {
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["eventTypes"], json!(replay.event_types));
        assert_eq!(s["filterToEventTypes"], json!(true));
        assert_eq!(s["order"], json!(order));
        assert!(s.get("sourceContextMount").is_none());
        assert_eq!(s["projectionHandlerSetNames"], json!([PROJECTION]));
    }
}

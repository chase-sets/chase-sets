use super::*;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "support.support-request-sup_1".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn merged(mut base: Value, members: Value) -> Value {
    for (name, value) in members.as_object().unwrap() {
        base[name] = value.clone();
    }
    base
}

fn request(members: Value) -> Fact {
    let base = json!({
        "factSchemaVersion": 1, "supportRequestId": "sup_1", "remedyId": "rmd_1",
        "idempotencyKey": "key_1", "causationId": null, "policyVersion": "policy-1",
        "occurredAt": AT, "coverageId": "cov_1", "requestedAmount": "40.00",
        "currencyCode": "usd", "reasonCode": "late",
    });
    fact(REQUESTED, merged(base, members))
}

fn value(members: Value) -> Fact {
    let base = json!({
        "factSchemaVersion": 1, "recoveredItemId": "rcv_1", "returnShipmentId": "rsh_1",
        "remedyId": "rmd_1", "recoveryId": "rec_1", "recoveryType": "resale-proceeds",
        "grossAmount": "30.00", "costAmount": "8.50", "currencyCode": "usd",
        "policyVersion": "returns-1", "evidenceReferences": ["receipt"], "recordedAt": AT,
    });
    fact(VALUE_REPORTED, merged(base, members))
}

fn reserved(coverage: &str, amount: &str) -> Fact {
    fact(
        RESERVED,
        json!({
            "coverageId": coverage, "remedyId": "rmd_1", "reservedAmount": amount,
            "currencyCode": "usd",
        }),
    )
}

fn settled(coverage: &str, amount: &str) -> Fact {
    fact(
        SETTLED,
        json!({ "coverageId": coverage, "allocation": { "platformFundedAmount": amount } }),
    )
}

fn ended(kind: &str, coverage: &str) -> Fact {
    fact(kind, json!({ "coverageId": coverage }))
}

fn posted(id: &str, net: &str) -> Fact {
    fact(
        RECOVERY_POSTED,
        json!({
            "recoveryId": id, "coverageId": "cov_1", "recoveryType": "resale-proceeds",
            "grossAmount": "30.00", "costAmount": "8.50", "netAmount": net, "currencyCode": "usd",
        }),
    )
}

/// The outcome's last word and its reason, for a request against a history.
fn outcome(history: &[Fact], funded: &str, members: Value) -> Result<Option<String>, Stop> {
    let asked = asked(&request(members))?.unwrap();
    let decided = Reserve::fold(history)?.reserve(&asked, funded)?;
    Ok(decided.map(|Decision { kind, payload }| {
        let reason = payload["reasonCode"].as_str().unwrap_or(kind);
        assert_eq!(kind == REJECTED, reason != kind);
        reason.to_owned()
    }))
}

fn recovery(history: &[Fact], members: Value) -> Result<Option<Value>, Stop> {
    let row = value(members);
    let decided = Reserve::fold(history)?.recover(&row, "cov_1")?;
    Ok(decided.map(|Decision { kind, payload }| {
        assert_eq!(kind, RECOVERY_POSTED);
        payload
    }))
}

#[test]
fn the_replays_match_the_worker_graph_contract_and_the_context() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    for replay in [RESERVE_REPLAY, RECOVER_REPLAY] {
        let named = |within: &Value, list: &str| -> Value {
            let found: Vec<_> = within[list]
                .as_array()
                .unwrap()
                .iter()
                .filter(|entry| entry["projectionName"] == json!(replay.projection))
                .collect();
            assert_eq!(found.len(), 1, "{list}");
            found[0].clone()
        };
        assert!(replay.valid());
        let s = named(&contract, "runners");
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(
            s["checkpointBatchSize"],
            json!(replay.checkpoint_stride.get())
        );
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
        let projection = replay.projection;
        assert_eq!(
            replay.checkpoint,
            format!("{projection}:{}:v1", replay.source)
        );
        assert_eq!(
            replay.lease,
            format!("projection-group:settlement.{projection}")
        );
        let g = named(&context, "projectionGroups");
        assert!(g.get("handlerKind").is_none());
        assert_eq!(g["sideEffectOnly"], json!(true));
        assert_eq!(g["resetStrategy"], json!("replay-only"));
        assert_eq!(g["ownedTables"], json!(OWNED_TABLES));
        assert_eq!(g["sourceContextNames"], json!([replay.source]));
        assert!(g.get("projectionRevision").is_none());
        assert_eq!(replay.revision, 1);
    }
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let runtime = include_str!("../../../api/protection-coverage-runtime.ts");
    let queries = include_str!("../../../read-model/protection-coverage-queries.ts");
    let facts =
        include_str!("../../../../../../../contracts/event-core/platform-coverage-facts.ts");
    let common = include_str!("../../../../../support/runtime-support/common.ts");
    let pins = [
        (
            include_str!(
                "../../../../liability-allocation/integrations/coverage-request/coverage-reservation-projection.ts"
            ),
            "",
            "",
            0x93d9_198d_0b1a_f98d,
        ),
        (
            include_str!("../../../../../index.ts"),
            "\"inventory.settlement-inventory-recovery-workflow\"",
            "\"identity.settlement-account-risk-source-projection\"",
            0x5003_d99f_5246_ce11,
        ),
        (
            include_str!("../../../domain/protection-coverage.ts"),
            "",
            "",
            0x5dd8_dd97_1592_0316,
        ),
        (
            runtime,
            "export function createProtectionCoverageRuntime(",
            "  async function settle(",
            0x915a_1914_8ad1_5c04,
        ),
        (
            runtime,
            "  async function settle(",
            "  async function release(",
            0x5ca3_6848_c9f5_fe7b,
        ),
        (
            facts,
            "export function normalizeProtectionCoverageSettledV1(",
            "export function normalizeSupportRequestRemedyCompletedV1(",
            0x43f9_91e1_2007_577d,
        ),
        (
            facts,
            "function normalizeAllocationFact(",
            "/**",
            0x0865_26bc_5e41_f741,
        ),
        (
            include_str!("../../../../../../../contracts/primitives/platform-coverage.ts"),
            "export function classifyLiabilityFundingKind(",
            "/**\n * Normalizes a liability allocation and binds it",
            0x91ea_91a4_509a_eb92,
        ),
        (
            runtime,
            "  async function recordRecovery(",
            "  const queries = buildQueries(",
            0x22b9_752e_8e69_78f8,
        ),
        (
            queries,
            "export async function getProtectionReservePoolBalance(",
            "/**",
            0xdb46_21fa_f905_79e4,
        ),
        (
            queries,
            "export async function getProtectionCoverageByRemedy(",
            "/**",
            0xa250_1712_dd19_7c42,
        ),
        (
            facts,
            "function assertNonEmpty(",
            "function normalizeAllocationFact(",
            0x804a_33c5_5301_5d87,
        ),
        (
            facts,
            "export function normalizeSupportRequestPlatformCoverageRequestedV1(",
            "export function normalizeSupportRequestRefundReleasedV1(",
            0xdb21_2fc4_278d_1e10,
        ),
        (
            include_str!("../../../../../../../contracts/primitives/platform-coverage.ts"),
            "export function normalizePlatformCoverageCurrencyCode(",
            "// ---",
            0x0ead_f3b4_2ee7_f1c3,
        ),
        (
            include_str!("../../../../../../../contracts/primitives/money.ts"),
            "",
            "export function applyBasisPointsToMoneyAmount(",
            0xd121_2920_317e_326f,
        ),
        (
            common,
            "export function normalizeRequiredText(",
            "export function normalizeCurrencyCode(",
            0x33aa_4f7a_187a_9931,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let text = text.replace('\r', "");
            let start = text.find(from).unwrap();
            let end = match *to {
                "" => text.len(),
                to => start + text[start..].find(to).unwrap(),
            };
            let hash = text[start..end]
                .bytes()
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from}|{to} {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

#[test]
fn a_request_is_normalized_as_the_contract_does() {
    let row = request(json!({
        "supportRequestId": " sup_1 ", "remedyId": "\u{feff}rmd_1", "idempotencyKey": "key_1\n",
        "causationId": " evt_0 ", "policyVersion": " policy-1", "occurredAt": " 2026-12-01T00:00:00Z ",
        "coverageId": " cov_1 ", "requestedAmount": " 0040.5 ", "currencyCode": " U\u{53}\u{44} ",
        "factSchemaVersion": 1.0, "note": "left out",
    }));
    let asked = asked(&row).unwrap().unwrap();
    assert_eq!(
        (
            asked.coverage.as_str(),
            asked.remedy.as_str(),
            asked.currency.as_str(),
            asked.amount
        ),
        ("cov_1", "rmd_1", "usd", 4050)
    );
    let decided = Reserve::default()
        .reserve(&asked, "100.00")
        .unwrap()
        .unwrap();
    assert_eq!(decided.kind, RESERVED);
    assert_eq!(
        decided.payload,
        json!({
            "factSchemaVersion": 1, "supportRequestId": "sup_1", "remedyId": "rmd_1",
            "idempotencyKey": "key_1", "causationId": "evt_0", "policyVersion": "policy-1",
            "occurredAt": "2026-12-01T00:00:00Z", "coverageId": "cov_1",
            "reservedAmount": "40.50", "currencyCode": "usd",
        })
    );
}

#[test]
fn a_request_the_contract_refuses_is_poison() {
    for name in [
        "supportRequestId",
        "remedyId",
        "idempotencyKey",
        "policyVersion",
        "coverageId",
        "requestedAmount",
        "currencyCode",
        "reasonCode",
        "occurredAt",
    ] {
        for bad in [Value::Null, json!(""), json!(" "), json!(5), json!(["a"])] {
            assert_eq!(
                asked(&request(json!({ name: bad }))),
                Err(Stop::Poison),
                "{name}"
            );
        }
    }
    for bad in [
        json!({ "factSchemaVersion": 2 }),
        json!({ "factSchemaVersion": "1" }),
        json!({ "factSchemaVersion": null }),
        json!({ "causationId": " " }),
        json!({ "causationId": 5 }),
        json!({ "currencyCode": "us" }),
        json!({ "currencyCode": "us1" }),
        json!({ "currencyCode": "usd usd" }),
        json!({ "requestedAmount": "0" }),
        json!({ "requestedAmount": "0.00" }),
        json!({ "requestedAmount": "-1.00" }),
    ] {
        assert_eq!(asked(&request(bad.clone())), Err(Stop::Poison), "{bad}");
    }
    let unread = json!({ "occurredAt": "December 1, 2026" });
    assert_eq!(asked(&request(unread.clone())), Err(Stop::Shape));
    let both = merged(unread, json!({ "coverageId": "" }));
    assert_eq!(asked(&request(both)), Err(Stop::Poison));
}

#[test]
fn another_type_passes_by_and_a_list_stalls() {
    for payload in [json!([]), json!("text"), Value::Null] {
        assert_eq!(asked(&fact(VALUE_REPORTED, payload.clone())), Ok(None));
        assert_eq!(recovered(&fact(REQUESTED, payload.clone())), Ok(None));
        assert_eq!(asked(&fact(REQUESTED, payload.clone())), Err(Stop::Data));
        assert_eq!(recovered(&fact(VALUE_REPORTED, payload)), Err(Stop::Data));
    }
    assert_eq!(recovered(&value(json!({}))), Ok(Some("rmd_1")));
    assert_eq!(
        recovered(&value(json!({ "remedyId": 5 }))),
        Err(Stop::Poison)
    );
}

#[test]
fn a_reserve_is_what_was_funded_less_what_is_held_and_spent_plus_what_came_back() {
    let history = [
        reserved("cov_2", "20.00"),
        reserved("cov_3", "15.00"),
        settled("cov_3", "15.00"),
        reserved("cov_4", "50.00"),
        ended(RELEASED, "cov_4"),
        reserved("cov_5", "50.00"),
        ended(EXPIRED, "cov_5"),
        // Neither a second end, nor one of a coverage never reserved, nor a
        // rejection moves anything.
        ended(RELEASED, "cov_3"),
        settled("cov_5", "50.00"),
        settled("cov_6", "50.00"),
        ended(REJECTED, "cov_7"),
        posted("rec_1", "7.50"),
        posted("rec_2", "-2.50"),
    ];
    // 70 - 20 - 15 + 7.50 - 2.50 = 40.
    assert_eq!(
        outcome(&history, "70.00", json!({})),
        Ok(Some(RESERVED.into()))
    );
    let short = Ok(Some("insufficient-reserve".into()));
    assert_eq!(outcome(&history, "69.99", json!({})), short);
    assert_eq!(outcome(&[], "0", json!({})), short);
    assert_eq!(outcome(&[], "40", json!({})), Ok(Some(RESERVED.into())));
    // PostgreSQL renders a pool that gave back more than it took as negative.
    assert_eq!(outcome(&[], "-5.00", json!({})), Err(Stop::Poison));
}

#[test]
fn a_coverage_asked_for_again_is_kept_or_refused_whatever_became_of_it() {
    let refused = Ok(Some("conflicting-terms".into()));
    for end in [
        None,
        Some(settled("cov_1", "40.00")),
        Some(ended(RELEASED, "cov_1")),
    ] {
        let mut history = vec![reserved("cov_1", "40.00")];
        history.extend(end);
        assert_eq!(outcome(&history, "0", json!({})), Ok(None));
        for other in [
            json!({ "requestedAmount": "40.01" }),
            json!({ "remedyId": "rmd_2" }),
        ] {
            assert_eq!(outcome(&history, "900.00", other), refused);
        }
        let euros = json!({ "currencyCode": "eur" });
        assert_eq!(outcome(&history, "900.00", euros.clone()), refused);
        let another = merged(euros, json!({ "coverageId": "cov_2" }));
        assert_eq!(
            outcome(&history, "900.00", another),
            Ok(Some("currency-mismatch".into()))
        );
    }
    let asked = asked(&request(json!({}))).unwrap().unwrap();
    let rejected = Reserve::default().reserve(&asked, "0").unwrap().unwrap();
    assert_eq!(rejected.kind, REJECTED);
    assert_eq!(rejected.payload["requestedAmount"], "40.00");
    assert!(rejected.payload.get("reservedAmount").is_none());
}

#[test]
fn an_id_every_object_inherits_is_one_the_incumbent_throws_on() {
    for id in INHERITED {
        assert_eq!(
            outcome(&[], "900.00", json!({ "coverageId": id })),
            Err(Stop::Poison)
        );
        let history = [reserved("cov_1", "40.00"), settled("cov_1", "40.00")];
        let members = json!({ "recoveryId": id });
        assert_eq!(recovery(&history, members), Err(Stop::Poison));
    }
}

#[test]
fn a_reserve_event_that_cannot_be_folded_stops_the_command() {
    let odd = |history: &[Fact]| Reserve::fold(history).err();
    let mut broken = reserved("cov_1", "40.00");
    for (bad, stop) in [
        (json!({ "reservedAmount": 40 }), Stop::Poison),
        (json!({ "reservedAmount": "40.001" }), Stop::Poison),
        (json!({ "coverageId": 5 }), Stop::Shape),
    ] {
        broken.payload = merged(reserved("cov_1", "40.00").payload, bad);
        assert_eq!(odd(&[fact(RESERVED, broken.payload.clone())]), Some(stop));
    }
    let unspent = fact(SETTLED, json!({ "coverageId": "cov_1" }));
    assert_eq!(
        odd(&[reserved("cov_1", "40.00"), unspent]),
        Some(Stop::Poison)
    );
    let other = fact("settlement.protection-coverage.noted.v1", json!({}));
    assert_eq!(odd(&[other]), Some(Stop::Poison));
    let most = "9999999999.99";
    assert_eq!(odd(&[reserved("cov_1", most)]), None);
    let beyond = [reserved("cov_1", most), reserved("cov_2", "0.01")];
    assert_eq!(odd(&beyond), Some(Stop::Poison));
}

#[test]
fn a_recovered_value_is_posted_to_its_settled_coverage() {
    let history = [reserved("cov_1", "40.00"), settled("cov_1", "40.00")];
    let payload = recovery(
        &history,
        json!({
            "recoveryId": " rec_1", "recoveredItemId": " rcv_1 ", "returnShipmentId": "rsh_1 ",
            "grossAmount": "3", "costAmount": " 8.5 ", "currencyCode": "USD",
            "policyVersion": " returns-1 ", "recordedAt": "2026-12-01T00:00:00+02:00",
            "evidenceReferences": [" receipt ", "", "photo", "receipt", " "],
        }),
    );
    assert_eq!(
        payload,
        Ok(Some(json!({
            "factSchemaVersion": 1, "recoveryId": "rec_1", "coverageId": "cov_1",
            "remedyId": "rmd_1", "recoveredItemId": "rcv_1", "returnShipmentId": "rsh_1",
            "recoveryType": "resale-proceeds", "grossAmount": "3.00", "costAmount": "8.50",
            "netAmount": "-5.50", "currencyCode": "usd", "policyVersion": "returns-1",
            "evidenceReferences": ["receipt", "photo"], "causationId": "evt_1",
            "occurredAt": "2026-12-01T00:00:00+02:00",
        })))
    );
}

#[test]
fn a_value_already_posted_is_kept_or_refused_before_anything_else_is_read() {
    let history = [posted("rec_1", "21.50")];
    let bare = json!({ "evidenceReferences": null, "recordedAt": null, "policyVersion": "" });
    assert_eq!(recovery(&history, bare), Ok(None));
    for other in [
        json!({ "grossAmount": "31.00" }),
        json!({ "costAmount": "8.49" }),
        json!({ "recoveryType": "carrier-claim" }),
        json!({ "currencyCode": "eur" }),
    ] {
        assert_eq!(recovery(&history, other), Err(Stop::Poison));
    }
    let row = value(json!({}));
    let reserve = Reserve::fold(&history).unwrap();
    assert_eq!(reserve.recover(&row, "cov_2"), Err(Stop::Poison));
    // The incumbent looks an id up as it was given and records it trimmed.
    assert_eq!(
        recovery(&history, json!({ "recoveryId": "rec_1 " })),
        Err(Stop::Poison)
    );
}

#[test]
fn a_value_that_fits_no_settled_coverage_is_poison() {
    let history = [reserved("cov_1", "40.00"), settled("cov_1", "40.00")];
    assert_eq!(recovery(&history[..1], json!({})), Err(Stop::Poison));
    assert_eq!(recovery(&[], json!({})), Err(Stop::Poison));
    for bad in [
        json!({ "remedyId": "rmd_2" }),
        json!({ "currencyCode": "eur" }),
        json!({ "recoveryType": "gift" }),
        json!({ "recoveryType": null }),
        json!({ "grossAmount": "0", "costAmount": "0.0" }),
        json!({ "grossAmount": "-1.00" }),
        json!({ "costAmount": 5 }),
        json!({ "recoveryId": null }),
        json!({ "recoveryId": " " }),
        json!({ "recoveredItemId": "" }),
        json!({ "returnShipmentId": 5 }),
        json!({ "policyVersion": " " }),
        json!({ "evidenceReferences": [] }),
        json!({ "evidenceReferences": [" "] }),
        json!({ "evidenceReferences": ["receipt", 5] }),
        json!({ "evidenceReferences": "receipt" }),
        json!({ "recordedAt": "" }),
    ] {
        assert_eq!(recovery(&history, bad.clone()), Err(Stop::Poison), "{bad}");
    }
    for unread in [json!(null), json!(5)] {
        let members = json!({ "recordedAt": unread });
        assert_eq!(recovery(&history, members), Err(Stop::Shape));
    }
    let written = json!({ "recordedAt": "Dec 1 2026" });
    let payload = recovery(&history, written).unwrap().unwrap();
    assert_eq!(payload["occurredAt"], "Dec 1 2026");
}

#[test]
fn money_is_read_and_written_as_the_primitive_does() {
    for (text, cents) in [
        ("0", 0),
        ("007", 700),
        ("1.5", 150),
        (" 1.05\u{a0}", 105),
        ("9999999999.99", LIMIT),
    ] {
        assert_eq!(unsigned(text), Some(cents), "{text}");
        assert_eq!(signed(&json!(text)), Ok(cents), "{text}");
        assert_eq!(signed(&json!(format!(" -{}", js::trim(text)))), Ok(-cents));
    }
    for text in [
        "",
        " ",
        ".5",
        "5.",
        "1.234",
        "1,000",
        "+1",
        "1e3",
        "1 .5",
        "10000000000.00",
        "99999999999999999999",
    ] {
        assert_eq!(unsigned(text), None, "{text}");
        assert_eq!(signed(&json!(text)), Err(Stop::Poison), "{text}");
    }
    for text in ["-", "--1", "- 1", "-.5"] {
        assert_eq!(signed(&json!(text)), Err(Stop::Poison), "{text}");
    }
    assert_eq!(unsigned("-0"), None);
    for (cents, text) in [(0, "0.00"), (5, "0.05"), (-5, "-0.05"), (-12345, "-123.45")] {
        assert_eq!(money(cents), text);
    }
}

#[test]
fn a_reserve_stream_is_named_for_its_currency() {
    assert_eq!(
        stream(&json!(" USD ")),
        Ok("settlement.protection-reserve-usd".into())
    );
    for bad in [json!("us"), json!("us-"), json!(5), Value::Null] {
        assert_eq!(stream(&bad), Err(Stop::Poison));
    }
}

/// What a settled 40.00 coverage records, for a changed command.
fn settling<'a>(currency: &'a Value, at: &'a Value) -> Settle<'a> {
    Settle {
        coverage: "cov_1",
        refund: "rfd_1",
        platform: 4000,
        seller: 1400,
        currency,
        policy: " policy-1 ",
        causation: "evt_1",
        at,
    }
}

fn reserved_for(support: Value) -> Fact {
    let mut row = reserved("cov_1", "40.00");
    row.payload["supportRequestId"] = support;
    row
}

#[test]
fn a_reserved_coverage_is_settled_for_one_refund() {
    let (usd, at) = (json!(" USD "), json!(AT));
    let command = settling(&usd, &at);
    let history = [reserved_for(json!("sup_1"))];
    let settle = |history: &[Fact], command: Settle<'_>| {
        let decided = Reserve::fold(history)?.settle(&command)?;
        Ok(decided.map(|Decision { kind, payload }| {
            assert_eq!(kind, SETTLED);
            payload
        }))
    };
    let mut expected = json!({
        "factSchemaVersion": 1, "supportRequestId": "sup_1", "remedyId": "rmd_1",
        "idempotencyKey": "coverage-settle:cov_1", "causationId": "evt_1",
        "policyVersion": "policy-1", "occurredAt": AT, "coverageId": "cov_1", "refundId": "rfd_1",
        "allocation": {
            "sellerFundedAmount": "14.00", "platformFundedAmount": "40.00", "currencyCode": "usd",
            "fundingKind": "split",
        },
        "currencyCode": "usd",
    });
    assert_eq!(settle(&history, command), Ok(Some(expected.clone())));
    expected["allocation"]["sellerFundedAmount"] = json!("0.00");
    expected["allocation"]["fundingKind"] = json!("platform-funded");
    let whole = Settle {
        seller: 0,
        ..command
    };
    assert_eq!(settle(&history, whole), Ok(Some(expected.clone())));
    // The refund that settled it is left alone, whatever else it says now.
    let after = [reserved_for(json!("sup_1")), fact(SETTLED, expected)];
    let euros = json!("eur");
    let again = Settle {
        currency: &euros,
        platform: 1,
        ..command
    };
    assert_eq!(settle(&after, again), Ok(None));
    let other = Settle {
        refund: "rfd_2",
        ..command
    };
    assert_eq!(settle(&after, other), Err(Stop::Poison));
    let ends = [RELEASED, EXPIRED].map(|kind| [reserved_for(json!("sup_1")), ended(kind, "cov_1")]);
    for history in &ends {
        assert_eq!(settle(history, command), Err(Stop::Poison));
    }
    assert_eq!(settle(&[], command), Err(Stop::Poison));
    let (untimed, blank) = (json!(""), json!(null));
    for refused in [
        Settle {
            currency: &euros,
            ..command
        },
        Settle {
            currency: &blank,
            ..command
        },
        Settle {
            platform: 3999,
            ..command
        },
        Settle {
            seller: -1,
            ..command
        },
        Settle {
            coverage: "toString",
            ..command
        },
        Settle {
            refund: " ",
            ..command
        },
        Settle {
            policy: "",
            ..command
        },
        Settle {
            at: &untimed,
            ..command
        },
        Settle {
            at: &blank,
            ..command
        },
    ] {
        assert_eq!(settle(&history, refused), Err(Stop::Poison), "{refused:?}");
    }
    let unread = json!("December 1, 2026");
    let unread = Settle {
        at: &unread,
        ..command
    };
    assert_eq!(settle(&history, unread), Err(Stop::Shape));
    // A reservation without its request cannot say whose it was.
    let nameless = [reserved_for(json!(null))];
    assert_eq!(settle(&nameless, command), Err(Stop::Poison));
}

#[test]
fn a_reservation_is_told_as_the_events_left_it() {
    let policy = json!({ "policyVersion": "policy-1" });
    let mut made = reserved("cov_1", "040.0");
    made.payload = merged(made.payload, policy);
    let after = |events: &[&Fact]| {
        let history: Vec<_> = events.iter().map(|event| (*event).clone()).collect();
        let reserve = Reserve::fold(&history).unwrap();
        let held = reserve.held("cov_1").unwrap();
        held.map(|held| {
            (
                held.status,
                held.reserved == "040.0",
                held.policy == "policy-1",
            )
        })
    };
    assert_eq!(after(&[&reserved("cov_2", "1.00")]), None);
    assert_eq!(after(&[&made]), Some(("reserved", true, true)));
    for (kind, status) in [(RELEASED, "released"), (EXPIRED, "expired")] {
        let over = ended(kind, "cov_1");
        assert_eq!(after(&[&made, &over]), Some((status, true, true)));
    }
    let mut consumed = settled("cov_1", "40.00");
    consumed.payload["refundId"] = json!("ref_1");
    let history = [made.clone(), consumed];
    let held = Reserve::fold(&history).unwrap().held("cov_1").unwrap();
    assert_eq!(held.unwrap().refund, Some("ref_1"));
    // A policy version that is not text is one nothing writes.
    made.payload["policyVersion"] = json!(1);
    let history = [made];
    let held = Reserve::fold(&history).unwrap().held("cov_1");
    assert_eq!(held, Err(Stop::Shape));
}

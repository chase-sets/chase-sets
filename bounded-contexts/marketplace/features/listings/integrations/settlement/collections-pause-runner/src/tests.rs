use super::*;

const AT: &str = "2026-12-01T00:00:00.000Z";
const NOW: &str = "2026-12-02T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "settlement.wallet-acc_seller".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn opened(account: Value) -> Fact {
    let payload = json!({ "accountId": account, "balanceAmount": "-125.00", "openedAt": AT });
    fact(COLLECTIONS_OPENED, payload)
}

fn seller() -> Command {
    command(&opened(json!("acc_seller"))).unwrap().unwrap()
}

fn decided(history: &[Fact]) -> Result<Option<Value>, Stop> {
    decide(history, &[], &seller(), NOW)
}

fn pause() -> Value {
    json!({
        "accountId": "acc_seller", "reasonCategory": "operations", "availableAgainOn": null,
        "availableAgainAt": null, "disabledAt": NOW, "disabledBy": "seller",
        "preserveOtherSide": true,
    })
}

/// The pause with members replaced.
fn with(extra: Value) -> Value {
    let mut base = pause();
    for (key, value) in extra.as_object().unwrap() {
        base[key] = value.clone();
    }
    base
}

fn without(member: &str) -> Value {
    let mut base = pause();
    base.as_object_mut().unwrap().remove(member).unwrap();
    base
}

/// The attempt's one event as the command stores it.
fn stamped() -> Stamped {
    Stamped {
        kind: DISABLED.into(),
        account: "acc_seller".into(),
        metadata: seller().metadata(),
    }
}

#[test]
fn the_replay_matches_the_worker_graph_contract_and_the_context() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let named = |within: &Value, list: &str| -> Value {
        let found: Vec<_> = within[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|entry| entry["projectionName"] == json!(PROJECTION))
            .collect();
        assert_eq!(found.len(), 1, "{list}");
        found[0].clone()
    };
    assert!(REPLAY.valid());
    let s = named(&contract, "runners");
    assert_eq!(s["subscriptionName"], json!(REPLAY.subscription));
    assert_eq!(s["handlerKind"], json!("projection"));
    assert_eq!(s["sourceContextName"], json!(REPLAY.source));
    assert_eq!(s["targetContextName"], json!(REPLAY.target));
    assert_eq!(s["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(s["checkpointKey"], json!(REPLAY.checkpoint));
    assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
    assert_eq!(
        s["checkpointBatchSize"],
        json!(REPLAY.checkpoint_stride.get())
    );
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(REPLAY.event_types));
    assert_eq!(CHECKPOINT, format!("{PROJECTION}:{}:v1", REPLAY.source));
    assert_eq!(LEASE, format!("projection-group:marketplace.{PROJECTION}"));
    let g = named(&context, "projectionGroups");
    assert!(g.get("handlerKind").is_none());
    assert_eq!(g["sideEffectOnly"], json!(true));
    assert_eq!(g["resetStrategy"], json!("replay-only"));
    assert_eq!(g["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(g["sourceContextNames"], json!([REPLAY.source]));
    assert!(g.get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let attempt = include_str!("../../../../../mutation-recovery/api/attempt.ts");
    let contracts = include_str!("../../../../../mutation-recovery/domain/contracts.ts");
    let aggregate = include_str!("../../../../domain/seller-listing-availability.ts");
    let runtime = include_str!("../../../../api/runtime.ts");
    let pins = [
        (
            include_str!("../../negative-balance-projection.ts"),
            "",
            "",
            0x0aa6_040b_b170_5715,
        ),
        (
            include_str!("../../../../api/listing-attempt.ts"),
            "",
            "",
            0x025f_31e3_47ca_d3ca,
        ),
        (
            include_str!("../../../../../../support/request-support/listing-attempt.ts"),
            "export function listingCommandInput<",
            "",
            0xa355_64e0_1b6e_9de6,
        ),
        (
            attempt,
            "export function hashMarketplaceRequest(",
            "export class MarketplaceAttemptError",
            0xd8a8_c008_f516_4dad,
        ),
        (
            attempt,
            "export function marketplaceAttemptBinding(",
            "export function marketplaceAttemptStream(",
            0x3bce_e0d5_18d1_b757,
        ),
        (
            contracts,
            "export const marketplaceAttemptIdSchema",
            "export const marketplaceListingMutationKinds",
            0x24d9_699c_7342_380f,
        ),
        (
            contracts,
            "export const marketplaceMutationRecoveryResultSchema",
            "export function marketplaceCanonicalRequest(",
            0xca17_dfa5_0e0e_8043,
        ),
        (
            contracts,
            "case \"seller.availability\":",
            "case \"seller.away\":",
            0xe2b0_2b1d_0c89_8b21,
        ),
        (
            aggregate,
            "case \"DisableSellerListingAvailability\": {",
            "case \"EnableSellerListingAvailability\": {",
            0xe73e_1438_5506_6c05,
        ),
        (
            aggregate,
            "export const evolveSellerListingAvailability",
            "",
            0x6e87_2f42_457b_b95b,
        ),
        (
            runtime,
            "function attemptFor(",
            "function assertExpectedListingVersion(",
            0x2ea3_2d93_4299_004d,
        ),
        (
            runtime,
            "disableSellerListingAvailability: async (",
            "enableSellerListingAvailability: async (",
            0x4813_fc2a_f48c_361f,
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

/// Both hashes were computed by the incumbent's functions for this fact.
#[test]
fn an_attempt_is_named_by_the_fact_and_the_account() {
    let command = seller();
    assert_eq!(
        command.stream,
        "marketplace.seller-listing-availability-acc_seller"
    );
    let fingerprint = "1c263bd1a343b1018bb2448b96c4d2f36ee41b0c8ea0a155602af1a80f02d542";
    assert_eq!(command.prefix(), format!("mla_{fingerprint}"));
    assert_eq!(
        command.metadata(),
        json!({
            "marketplaceAttempt": {
                "schemaVersion": 1, "mutationKind": "seller.availability",
                "attemptKeyFingerprint": fingerprint,
                "requestHash": "f6a34b6a876eb71ff27e930874ab5635b081a89aff41ac9d81531b2ca091baad",
            },
        })
    );
    let mut later = opened(json!("acc_seller"));
    later.id = "evt_2".into();
    let later = super::command(&later).unwrap().unwrap();
    assert_eq!(later.stream, command.stream);
    assert_ne!(later.prefix(), command.prefix());
}

#[test]
fn an_account_outside_the_recovery_contract_quarantines() {
    let long = "a".repeat(1024);
    for account in ["a", "acc_S-1:2.3,4=5|6%7", long.as_str()] {
        let command = command(&opened(json!(account))).unwrap().unwrap();
        assert_eq!(command.account, account);
    }
    for refused in [
        Value::Null,
        json!(5),
        json!(["acc_seller"]),
        json!(""),
        json!(" acc_seller"),
        json!("acc_seller\n"),
        json!("acc_\u{e9}"),
        json!("acc/seller"),
        json!("a".repeat(1025)),
    ] {
        assert_eq!(command(&opened(refused)), Err(Stop::Poison));
    }
    assert_eq!(
        command(&fact(COLLECTIONS_OPENED, json!({}))),
        Err(Stop::Poison)
    );
}

#[test]
fn listings_that_are_open_pause_for_operations() {
    assert_eq!(decided(&[]), Ok(Some(pause())));
    let resumed = [fact(DISABLED, pause()), fact(ENABLED, json!({}))];
    assert_eq!(decided(&resumed), Ok(Some(pause())));
}

#[test]
fn only_the_same_pause_stands() {
    let earlier = json!({ "disabledAt": AT, "disabledBy": "scheduled" });
    for same in [pause(), without("availableAgainAt"), with(earlier)] {
        assert_eq!(decided(&[fact(DISABLED, same)]), Ok(None));
    }
    for other in [
        with(json!({ "reasonCategory": "travel" })),
        with(json!({ "reasonCategory": null })),
        with(json!({ "availableAgainOn": "2026-12-09" })),
        with(json!({ "availableAgainAt": "2026-12-09T00:00:00.000Z" })),
        without("availableAgainOn"),
        without("reasonCategory"),
    ] {
        assert_eq!(decided(&[fact(DISABLED, other)]), Ok(Some(pause())));
    }
    // The last pause is the one that counts.
    let travel = with(json!({ "reasonCategory": "travel" }));
    let history = [fact(DISABLED, pause()), fact(DISABLED, travel)];
    assert_eq!(decided(&history), Ok(Some(pause())));
}

#[test]
fn the_offers_side_and_away_windows_leave_the_listings_as_they_were() {
    for kind in ELSEWHERE {
        let elsewhere = || fact(kind, with(json!({ "scope": "both" })));
        assert_eq!(decided(&[elsewhere()]), Ok(Some(pause())), "{kind}");
        let history = [fact(DISABLED, pause()), elsewhere()];
        assert_eq!(decided(&history), Ok(None), "{kind}");
    }
}

#[test]
fn a_stored_fact_the_aggregate_does_not_know_quarantines() {
    let odd = "marketplace.seller-listing-availability.archived";
    assert_eq!(decided(&[fact(odd, json!({}))]), Err(Stop::Poison));
    assert_eq!(decided(&[fact(DISABLED, json!([]))]), Err(Stop::Poison));
}

/// A recorded attempt is over, whatever the seller did since.
#[test]
fn an_attempt_the_stream_already_holds_decides_nothing() {
    let history = [fact(DISABLED, pause()), fact(ENABLED, json!({}))];
    let decide = |stamped: &[Stamped]| decide(&history, stamped, &seller(), NOW);
    assert_eq!(decide(&[]), Ok(Some(pause())));
    assert_eq!(decide(&[stamped()]), Ok(None));
    let other = |change: fn(&mut Stamped)| {
        let mut event = stamped();
        change(&mut event);
        event
    };
    let offers = other(|event| event.kind = ELSEWHERE[0].into());
    assert_eq!(decide(&[offers]), Err(Stop::Poison));
    let offers = other(|event| event.kind = ELSEWHERE[0].into());
    assert_eq!(decide(&[stamped(), offers]), Ok(None));
    for conflict in [
        other(|event| event.account = "acc_other".into()),
        other(|event| event.metadata = json!({})),
        other(|event| event.metadata = Value::Null),
        other(|event| event.metadata["marketplaceAttempt"]["requestHash"] = json!("0")),
        other(|event| event.metadata["marketplaceAttempt"]["mutationKind"] = json!("seller.away")),
        other(|event| event.metadata["marketplaceAttempt"]["attemptKeyFingerprint"] = Value::Null),
    ] {
        assert_eq!(decide(&[stamped(), conflict]), Err(Stop::Poison));
    }
    // The schema version is recorded, not compared.
    let version = other(|event| event.metadata["marketplaceAttempt"]["schemaVersion"] = json!(2));
    assert_eq!(decide(&[version]), Ok(None));
}

/// Added money moves through a wallet as events of its own, which pause nobody, and no amount of the one event that
/// does is read.
#[test]
fn added_money_pauses_nobody() {
    let source = include_str!("../../../../../../../settlement/features/wallets/domain/domain.ts");
    let wallet: std::collections::BTreeSet<&str> = source
        .split('"')
        .filter(|text| text.starts_with("settlement.wallet."))
        .collect();
    let added = wallet
        .iter()
        .filter(|kind| kind.contains(".prepaid-"))
        .count();
    assert_eq!(added, 8, "{wallet:?}");
    for kind in wallet.into_iter().chain(["settlement.wallet.not-known.v9"]) {
        let pauses = kind == COLLECTIONS_OPENED;
        // The pass steps over a type that is not handled, whatever its payload holds.
        assert_eq!(EVENT_TYPES.contains(&kind), pauses, "{kind}");
        let split = json!({
            "accountId": "acc_seller", "balanceAmount": "-125.00", "amount": "-1.00",
            "prepaidPortions": [{ "fundingId": "wfp_1", "amount": "12.50" }],
        });
        let expected = pauses.then(seller);
        assert_eq!(command(&fact(kind, split)), Ok(expected), "{kind}");
    }
    for amount in [json!("0.00"), json!("125.00"), json!(-1), Value::Null] {
        let payload = json!({ "accountId": "acc_seller", "balanceAmount": amount });
        assert_eq!(
            command(&fact(COLLECTIONS_OPENED, payload)),
            Ok(Some(seller()))
        );
    }
}

#[test]
fn another_type_passes_by_and_a_payload_that_is_no_object_stalls() {
    let closed = fact("settlement.wallet.credited", json!([]));
    assert_eq!(command(&closed), Ok(None));
    for payload in [json!([]), json!("text"), Value::Null] {
        assert_eq!(command(&fact(COLLECTIONS_OPENED, payload)), Err(Stop::Data));
    }
}

/// The worker's host keeps an object's members as written, and so do these tests.
#[test]
fn a_hash_does_not_depend_on_the_order_its_members_are_written_in() {
    let request = json!({
        "status": "unavailable",
        "reasonCategory": REASON,
        "availableAgainOn": null,
        "availableAgainAt": null,
    });
    assert!(request.to_string().starts_with(r#"{"status""#));
    assert_eq!(sha256(&request), request_hash());
    let key = sha256(&json!(["negative-balance", "evt_1", "acc_seller"]));
    let target = json!({ "kind": "seller", "id": "acc_seller" });
    assert_eq!(
        sha256(&json!(["acc_seller", KIND, target, key])),
        "1c263bd1a343b1018bb2448b96c4d2f36ee41b0c8ea0a155602af1a80f02d542"
    );
}

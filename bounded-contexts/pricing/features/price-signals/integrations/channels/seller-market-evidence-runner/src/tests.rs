use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const SUBJECT: &str = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "identity.account-acc_1".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn admitted(payload: Value) -> Fact {
    fact(ADMITTED, payload)
}

fn ms(text: &str) -> i64 {
    match time::parse(text) {
        Parsed::Ms(at) => at,
        other => panic!("{other:?}"),
    }
}

#[test]
fn the_replays_match_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let mut found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    found.sort_by_key(|s| s["order"].as_u64());
    assert_eq!(found.len(), REPLAYS.len());
    for (s, (replay, order)) in found.into_iter().zip(REPLAYS) {
        assert!(replay.valid());
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["order"], json!(order));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(
            s["checkpointBatchSize"],
            json!(replay.checkpoint_stride.get())
        );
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
    }
}

#[test]
fn the_context_declares_the_group_and_its_reset() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(
        groups[0]["sourceContextNames"],
        json!(REPLAYS.map(|(replay, _)| replay.source))
    );
    assert!(groups[0].get("projectionRevision").is_none());
    assert!(REPLAYS.iter().all(|(replay, _)| replay.revision == 1));
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            include_str!("../../seller-market-evidence-projection.ts"),
            "export function buildPricingSellerMarketEvidenceProjectionHandlers(",
            "",
            0xc241_b935_59c6_f6c0,
        ),
        (
            include_str!(
                "../../../../../../../channels/features/connector-feed/read-model/seller-market-evidence.ts"
            ),
            "export async function resolveSellerMarketEvidenceSubject(",
            "/**\n * Disconnect removes",
            0x55a0_3616_e7fe_4f90,
        ),
        (
            include_str!("../../../../../../support/runtime-support/host-ports.ts"),
            "          sellerMarketEvidenceSubjects: {",
            "    ...(sellerMarketNames",
            0x38b8_37e0_8bed_0b41,
        ),
        (
            include_str!("../../../../../../index.ts"),
            "          \"channels.pricing-seller-market-evidence-projection\": () =>",
            "      ...buildEventReactionsFromManifest({",
            0x49df_5506_5148_f9bc,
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
            (hash != *pin).then(|| format!("{from} {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
    let policy = include_str!("../../../../read-model/seller-market-evidence-retention-policy.ts");
    assert!(policy.contains("sellerMarketEvidenceRetentionSeconds = 180 * 86_400;"));
    assert_eq!(RETENTION_MS, 180 * 86_400 * 1000);
}

#[test]
fn evidence_must_name_its_subject() {
    for kind in [ADMITTED, WITHDRAWN] {
        assert_eq!(
            subject(&fact(kind, json!({ "subject": "s" }))).unwrap(),
            "s"
        );
        for payload in [
            json!({}),
            json!({ "subject": null }),
            json!({ "subject": "" }),
            json!({ "subject": 7 }),
            json!({ "subject": ["s"] }),
        ] {
            assert_eq!(subject(&fact(kind, payload)), Err(Stop::Poison("subject")));
        }
        for payload in [json!([]), json!("text"), Value::Null] {
            assert_eq!(subject(&fact(kind, payload)), Err(Stop::Data));
        }
    }
}

#[test]
fn a_closure_names_its_account_by_its_stream() {
    let mut row = fact(CLOSED, json!({}));
    assert_eq!(account(&row), Ok("acc_1"));
    // PostgreSQL refuses a blank account, which quarantines the stream too.
    row.stream = "identity.account-".into();
    assert_eq!(account(&row), Ok(""));
    row.stream = "identity.user-usr_1".into();
    assert_eq!(account(&row), Err(Stop::Poison("streamId")));
    row.payload = json!([]);
    assert_eq!(account(&row), Err(Stop::Data));
}

#[test]
fn evidence_is_kept_for_a_hundred_and_eighty_days() {
    let now = ms("2026-12-01T00:00:00.000Z");
    let old = |captured: Value| expired(&admitted(json!({ "capturedAt": captured })), now);
    assert_eq!(old(json!("2026-06-04T00:00:00.000Z")), Ok(false));
    assert_eq!(old(json!("2026-06-03T23:59:59.999Z")), Ok(true));
    assert_eq!(old(json!("2026-06-04T02:00:00.000+02:00")), Ok(false));
    assert_eq!(old(json!("2026-06-04T01:59:59.999+02:00")), Ok(true));
    // No date is not a number, which nothing is older than.
    for no_date in [json!(null), json!(""), json!("infinity")] {
        assert_eq!(old(no_date), Ok(false));
    }
    assert_eq!(expired(&admitted(json!({})), now), Ok(false));
    for unread in [json!("2026-12-01"), json!("now"), json!(1), json!(true)] {
        assert_eq!(old(unread), Err(Stop::Unported("capturedAt")));
    }
}

#[test]
fn only_a_lower_case_uuid_is_resolved() {
    assert!(resolvable(SUBJECT));
    for other in [
        "",
        "subject",
        "0A1B2C3D-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
        "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d\n",
        "0a1b2c3d4-e5f-4a6b-8c7d-9e0f1a2b3c4d",
        "0a1b2c3g-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
        "{0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c}",
    ] {
        assert!(!resolvable(other), "{other}");
    }
}

#[test]
fn the_products_are_a_list() {
    let of = |products: Value| products_of(json!({ "products": products }));
    fn products_of(payload: Value) -> Result<usize, Stop> {
        products(&admitted(payload)).map(<[Value]>::len)
    }
    assert_eq!(of(json!([])), Ok(0));
    assert_eq!(of(json!([null, {}])), Ok(2));
    assert_eq!(of(json!("")), Ok(0));
    for thrown in [json!(null), json!("a"), json!(1), json!({ "0": {} })] {
        assert_eq!(of(thrown), Err(Stop::Poison("products")));
    }
    assert_eq!(products_of(json!({})), Err(Stop::Poison("products")));
}

#[test]
fn a_capture_binds_each_member_as_postgresql_reads_it() {
    let seller = Seller {
        account: "acc_s".into(),
        connection: "chn_s".into(),
    };
    let row = admitted(json!({
        "requestId": "req_1", "subject": SUBJECT, "currencyCode": "USD", "capturedAt": AT, "products": [],
    }));
    let values = |product: Value| capture(&row, &seller, &product);
    let answered = |status: &str| json!({ "status": status, "coverage": "complete" });
    let texts = |values: [Option<String>; 15]| values.map(|v| v.unwrap_or("NULL".into()));
    assert_eq!(
        values(json!({
            "providerProductId": 101, "catalogItemId": "cat_1",
            "sales": answered("observed"), "listings": answered("unavailable"),
        }))
        .map(texts),
        Ok([
            "req_1",
            "101",
            "acc_s",
            "chn_s",
            SUBJECT,
            "cat_1",
            "USD",
            AT,
            "observed",
            "complete",
            "unavailable",
            "complete",
            AT,
            "NULL",
            "NULL",
        ]
        .map(str::to_owned))
    );
    // The one printing and language its asks were asked for in.
    let only = values(json!({
        "sales": answered("observed"),
        "listings": { "status": "observed", "printing": "Holofoil", "language": "English", "rows": [] },
    }));
    let only = only.map(texts).unwrap();
    assert_eq!([&only[13], &only[14]], ["Holofoil", "English"]);
    // What is missing, and what is a number or a flag, is PostgreSQL's to refuse.
    let odd = values(json!({
        "providerProductId": 1.5, "catalogItemId": true,
        "sales": { "status": null }, "listings": 7,
    }));
    let odd = odd.map(texts).unwrap();
    assert_eq!(
        [&odd[1], &odd[5], &odd[8], &odd[10]],
        ["1.5", "true", "NULL", "NULL"]
    );
    for (product, stop) in [
        (json!(null), Stop::Poison("sales")),
        (
            json!({ "listings": answered("observed") }),
            Stop::Poison("sales"),
        ),
        (
            json!({ "sales": answered("observed"), "listings": null }),
            Stop::Poison("listings"),
        ),
        (
            json!({ "sales": answered("observed"), "listings": answered("observed"), "catalogItemId": ["cat_1"] }),
            Stop::Unported("catalogItemId"),
        ),
    ] {
        assert_eq!(values(product), Err(stop));
    }
}

#[test]
fn a_read_that_failed_or_contradicts_itself_replaces_no_asks() {
    for coverage in ["complete", "partial", "none", "", "2"] {
        assert!(replaces(Some("observed"), Some(coverage)), "{coverage}");
        assert!(!replaces(Some("unavailable"), Some(coverage)), "{coverage}");
        assert!(!replaces(None, Some(coverage)), "{coverage}");
    }
    for coverage in ["unknown", "inconsistent"] {
        assert!(!replaces(Some("observed"), Some(coverage)), "{coverage}");
    }
    assert!(replaces(Some("observed"), None));
}

#[test]
fn the_rows_of_an_answer_become_a_list_per_member() {
    let asks = |rows: Value| columns(&json!({ "listings": { "rows": rows } }), "listings", &ASK);
    let texts = |texts: [&str; 2]| texts.map(|text| Some(text.to_owned())).to_vec();
    assert_eq!(
        asks(json!([
            { "sellerOrdinal": 1, "condition": "Near Mint", "printing": "Normal", "language": "English", "deliveredAmount": "3.00" },
            { "sellerOrdinal": 2, "condition": "Damaged", "printing": "Foil", "deliveredAmount": 2.5 },
        ])),
        Ok(Some([
            texts(["1", "2"]),
            texts(["Near Mint", "Damaged"]),
            texts(["Normal", "Foil"]),
            vec![Some("English".into()), None],
            texts(["3.00", "2.5"]),
        ]))
    );
    assert_eq!(asks(json!([])), Ok(None));
    // A row that is no object holds nothing, and a row that is nothing throws.
    assert_eq!(
        asks(json!([7])),
        Ok(Some(
            [const { Vec::new() }; 5].map(|_: Vec<Option<String>>| vec![None])
        ))
    );
    for (rows, stop) in [
        (json!(null), Stop::Poison("listings")),
        (json!([{}, null]), Stop::Poison("listings")),
        (json!({ "0": {} }), Stop::Unported("listings")),
        (
            json!([{ "condition": ["Near Mint"] }]),
            Stop::Unported("condition"),
        ),
    ] {
        assert_eq!(asks(rows), Err(stop));
    }
    assert_eq!(
        columns(&json!({ "sales": {} }), "sales", &SALE),
        Err(Stop::Poison("sales"))
    );
}

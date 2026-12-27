use crate::{check::*, material::*};
use chase_sets_channels_connection_health_runner::health::Outcome;
use serde_json::{Map, Value, json};

const RULES_TS: &str = include_str!("../../../domain/setup-reconciliation.ts");
const MATERIAL_TS: &str = include_str!("../../../domain/setup-material.ts");
const LISTING_TS: &str = include_str!("../../setup-listing.ts");

/// Text without its line breaks and indentation.
fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn check(revision: &str, attempt: i32) -> Check {
    Check {
        connection: "chn_1".into(),
        setup: 2,
        cycle: 3,
        revision: revision.into(),
        attempt,
    }
}

/// The digests are recorded from `sellerSetupWorkId` and `healthDigest`.
#[test]
fn a_check_is_known_by_the_incumbent_names() {
    for (revision, work) in [
        (
            "fallback",
            "68d0ac713346a87edf07dcca767bffd805d8aeff0541aa25781acc51235a472f",
        ),
        (
            r#"["pol_1","4"]"#,
            "65695ae61fe7be3767d1e3de7ad9136fae91e55ea36444c56056f4bea8375785",
        ),
    ] {
        assert_eq!(check(revision, 1).work(), work);
        assert_eq!(check(revision, 4).work(), work);
    }
    assert_eq!(
        check("fallback", 1).fingerprint(),
        "752b9bd829d1bc9ed2b7af3b7479dbe21b53a275cdf1f638a1af523f90551afc"
    );
    let at = "2026-12-25T00:00:00.000Z";
    for (found, result, eligible, outcome) in [
        (Found::Current, "current", true, Outcome::Success),
        (
            Found::Changed,
            "attention-required",
            false,
            Outcome::Failure,
        ),
        (Found::Unknown, "unknown", false, Outcome::Failure),
    ] {
        assert_eq!(
            check("fallback", 1).eligibility(found, at),
            json!({
                "schemaVersion": "ChannelSellerSetupEligibility/v1", "connectionId": "chn_1",
                "setupGeneration": 2, "scheduleGeneration": 3, "result": result,
                "eligible": eligible, "observedAt": at,
            })
        );
        assert_eq!(found.outcome(), outcome);
    }
}

#[test]
fn a_check_is_due_when_the_incumbent_has_it_due() {
    let cycle = Next {
        cycle: 4,
        attempt: 0,
        due: 7 + CADENCE,
    };
    for attempt in 1..=ATTEMPTS {
        for found in [Found::Current, Found::Changed] {
            assert_eq!(check("fallback", attempt).next(found, 7), cycle);
        }
    }
    for (attempt, wait) in (1..).zip(BACKOFF) {
        assert_eq!(
            check("fallback", attempt).next(Found::Unknown, 7),
            Next {
                cycle: 3,
                attempt,
                due: 7 + wait
            }
        );
    }
    assert_eq!(check("fallback", ATTEMPTS).next(Found::Unknown, 7), cycle);

    let waits = BACKOFF.map(|wait| (wait / 1000).to_string()).join(", ");
    let rules = format!(
        "const tuple = Object.freeze({{ cadenceSeconds: {}, retryBackoffSeconds: Object.freeze([{waits}]), maxAttempts: {ATTEMPTS}, }});",
        CADENCE / 1000
    );
    let incumbent = flat(RULES_TS);
    for rule in [
        rules.as_str(),
        &format!("policyKey: \"{POLICY}\","),
        "const retry = result === \"unknown\" && attempt < tuple.maxAttempts;",
        "return { newCycle: !retry,",
    ] {
        assert!(incumbent.contains(rule), "{rule}");
    }
    let value: Value = serde_json::from_str(RULES).unwrap();
    assert_eq!(value["cadenceSeconds"], CADENCE / 1000);
    assert_eq!(value["maxAttempts"], ATTEMPTS);
    assert_eq!(
        value["retryBackoffSeconds"],
        json!(BACKOFF.map(|wait| wait / 1000))
    );
}

/// `tests/setup-fixtures.ts`
fn policy(kind: &str) -> Value {
    let more = match kind {
        "fulfillment" => json!({
            "handlingTime": { "value": 1, "unit": "DAY" },
            "shippingOptions": [{
                "optionType": "DOMESTIC", "costType": "FLAT_RATE",
                "shippingServices": [{
                    "shippingServiceCode": "USPSPriority",
                    "shippingCost": { "value": "5.00", "currency": "USD" },
                }],
            }],
        }),
        "payment" => json!({ "immediatePay": true, "paymentMethods": [] }),
        _ => json!({
            "returnsAccepted": true, "returnPeriod": { "value": 30, "unit": "DAY" },
            "returnShippingCostPayer": "BUYER",
        }),
    };
    let mut policy = json!({
        "marketplaceId": "EBAY_US", "name": format!("{kind} policy"),
        "categoryTypes": [{ "name": "ALL_EXCLUDING_MOTORS_VEHICLES", "default": false }],
    });
    policy[format!("{kind}PolicyId")] = format!("{kind}-1").into();
    let Value::Object(more) = more else {
        unreachable!()
    };
    policy.as_object_mut().unwrap().extend(more);
    policy
}

fn location(key: &str) -> Value {
    json!({
        "merchantLocationKey": key, "name": "Synthetic warehouse",
        "merchantLocationStatus": "ENABLED", "locationTypes": ["WAREHOUSE"],
        "location": {
            "address": { "city": "Austin", "stateOrProvince": "TX", "postalCode": "78701", "country": "US" },
            "locationId": "synthetic-location",
        },
    })
}

fn item(kind: &str) -> Value {
    match kind {
        "location" => location("warehouse-1"),
        kind => policy(kind),
    }
}

/// What is listed when eBay lists just this one.
fn listed(kind: &str, item: Value) -> Option<Listed> {
    let mut answer = json!({ "total": 1 });
    match KINDS.iter().find(|known| known.name == kind) {
        Some(known) => {
            answer[format!("{kind}Policies")] = json!([item]);
            known.listed(&answer)
        }
        None => {
            answer["locations"] = json!([item]);
            let mut locations = Locations::default();
            locations.take(&answer)?.then_some(locations.listed)
        }
    }
}

/// The fingerprints are recorded from `materialFingerprint`.
#[test]
fn material_has_the_incumbent_fingerprint() {
    for (kind, id, expected) in [
        (
            "fulfillment",
            "fulfillment-1",
            "83dc06b09a581604171ac24b25309a22426456b41c5cbee20f3ece70b2871d5e",
        ),
        (
            "payment",
            "payment-1",
            "1a03e9a8e957f2740bbe4b09d2eade1f178be82ef6543405ce29c48a1706cecc",
        ),
        (
            "return",
            "return-1",
            "ce3a38c17d02bf3325dad0868f95eef20f7e3de90b90ba9e7a4728b577334489",
        ),
        (
            "location",
            "warehouse-1",
            "0a1459ab57c133cd1633729bb1c10cf6d0e5f92c7209601d8a2543cdafc11325",
        ),
    ] {
        let listed = listed(kind, item(kind)).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[id], format!("v1:{expected}"), "{kind}");
    }
    for (text, expected) in [
        (
            r#"{"name":"n","marketplaceId":"EBAY_US","paymentPolicyId":"p","zero":-0,"one":1.0,"half":0.5,"third":0.3333333333333333,"big":12345678901234567890,"far":1e21,"near":1e-7,"list":[2.50,1E2]}"#,
            "0e7c0e42e995dda7b0c321217290ec2e1f1730e7108991bd31c11aa38e3bd4ee",
        ),
        (
            r#"{"paymentPolicyId":"p","marketplaceId":"EBAY_US","name":"Caf\u00e9 \ud83d\ude00","description":"one\n\ttwo \"three\" \\ \u2028","\uff61":1,"\ud83d\ude00":2,"10":3,"9":4,"__proto__":{"b":[],"a":{}}}"#,
            "4b471bc5892d8baf96e76040bf4538800e6660458de2fc7369fd60e2d860f4c1",
        ),
    ] {
        let item = serde_json::from_str(text).unwrap();
        assert_eq!(
            listed("payment", item).unwrap()["p"],
            format!("v1:{expected}")
        );
    }
}

/// What the incumbent takes was recorded for each of these.
#[test]
fn an_item_is_refused_where_the_incumbent_refuses_it() {
    let nested = |depth: usize| -> Value {
        serde_json::from_str(&format!("{}{}", "[".repeat(depth), "]".repeat(depth))).unwrap()
    };
    let smiles = |count: usize| Value::from("\u{1f600}".repeat(count));
    let wide: Map<_, _> = (0..1001).map(|at| (format!("k{at}"), at.into())).collect();
    let cost = "/shippingOptions/0/shippingServices/0/shippingCost";
    for (kind, at, value, taken) in [
        ("fulfillment", "/name", json!("a\nb"), false),
        ("fulfillment", "/name", json!(""), false),
        ("fulfillment", "/name", smiles(2048), true),
        ("fulfillment", "/name", smiles(2049), false),
        ("fulfillment", "/description", json!("a\nb\tc\r"), true),
        ("fulfillment", "/description", json!("a\u{7}"), false),
        ("fulfillment", "/description", json!("\u{7f}"), true),
        ("fulfillment", "/marketplaceId", json!("EBAY_GB"), false),
        ("fulfillment", "/handlingTime", json!({ "value": 1 }), false),
        (
            "fulfillment",
            "/handlingTime",
            json!({ "value": "1", "unit": "DAY" }),
            false,
        ),
        (
            "fulfillment",
            "/handlingTime",
            json!({ "value": 1.5, "unit": "", "more": null }),
            true,
        ),
        ("fulfillment", "/globalShipping", json!(1), false),
        (
            "fulfillment",
            "/categoryTypes",
            json!([{ "default": true }]),
            false,
        ),
        (
            "fulfillment",
            "/shippingOptions",
            json!(vec![json!({}); 1000]),
            true,
        ),
        (
            "fulfillment",
            "/shippingOptions",
            json!(vec![json!({}); 1001]),
            false,
        ),
        (
            "fulfillment",
            cost,
            json!({ "value": 5, "currency": "USD" }),
            false,
        ),
        ("fulfillment", "/another", json!(null), true),
        ("fulfillment", "/another", nested(8), true),
        ("fulfillment", "/another", nested(9), false),
        ("fulfillment", "/another", json!(vec![1; 1001]), false),
        ("fulfillment", "/another", wide.into(), true),
        ("fulfillment", "/another", json!("x".repeat(4097)), false),
        ("payment", "/immediatePay", json!(null), false),
        (
            "payment",
            "/paymentMethods",
            json!([{ "recipientAccountReference": { "referenceId": 1 } }]),
            false,
        ),
        ("return", "/returnPeriod", json!(null), false),
        (
            "return",
            "/internationalOverride",
            json!({ "returnsAccepted": true, "returnPeriod": { "value": 30, "unit": "DAY" } }),
            true,
        ),
        (
            "return",
            "/internationalOverride",
            json!({ "returnsAccepted": "yes" }),
            false,
        ),
        ("location", "/name", json!(""), true),
        ("location", "/merchantLocationKey", json!(""), false),
        ("location", "/location", json!({}), true),
        ("location", "/location/address", json!(null), false),
        (
            "location",
            "/location/geoCoordinates",
            json!({ "latitude": 30.267153, "longitude": -97.7430608 }),
            true,
        ),
        (
            "location",
            "/locationInstructions",
            json!("Ring\ntwice"),
            true,
        ),
        ("location", "/locationTypes", json!("WAREHOUSE"), false),
        (
            "location",
            "/operatingHours",
            json!([{ "dayOfWeekEnum": "MONDAY", "intervals": [{ "open": "09:00:00" }] }]),
            false,
        ),
        (
            "location",
            "/specialHours",
            json!([{ "date": "2026-12-25", "intervals": [] }]),
            true,
        ),
    ] {
        let mut item = item(kind);
        let (parent, name) = at.rsplit_once('/').unwrap();
        item.pointer_mut(parent).unwrap()[name] = value;
        assert_eq!(listed(kind, item).is_some(), taken, "{kind} {at}");
    }
    for (kind, name, taken) in [
        ("fulfillment", "name", false),
        ("payment", "marketplaceId", false),
        ("return", "returnPolicyId", false),
        ("return", "categoryTypes", true),
        ("location", "merchantLocationKey", false),
        ("location", "location", false),
        ("location", "merchantLocationStatus", false),
        ("location", "locationTypes", false),
        ("location", "name", true),
    ] {
        let mut item = item(kind);
        item.as_object_mut().unwrap().remove(name).unwrap();
        assert_eq!(listed(kind, item).is_some(), taken, "{kind} without {name}");
    }
}

/// Each field that Chase Sets reads as one plain value, and what it has to be.
#[test]
fn every_known_field_is_read_as_the_incumbent_reads_it() {
    fn fields(shape: &Shape, found: &mut Vec<String>) {
        match shape {
            Shape::List(item) => fields(item, found),
            Shape::Object(known, _) => {
                for (name, shape) in known.iter().copied().flatten() {
                    let read = match shape {
                        Shape::Text => "text",
                        Shape::Prose => "prose",
                        Shape::Flag => "boolean",
                        Shape::Number => "number",
                        shape => {
                            fields(shape, found);
                            continue;
                        }
                    };
                    found.push(format!("{name}: {read}"));
                }
            }
            _ => {}
        }
    }
    let mut ours = Vec::new();
    for shape in KINDS.iter().map(|kind| &kind.item).chain([&LOCATION]) {
        fields(shape, &mut ours);
    }
    let incumbent = flat(MATERIAL_TS);
    let words: Vec<&str> = incumbent.split(' ').collect();
    let mut theirs: Vec<String> = words
        .windows(2)
        .filter(|pair| pair[0].ends_with(':'))
        .map(|pair| pair.join(" ").trim_end_matches(',').to_owned())
        .filter(|field| {
            let read = field.split(' ').next_back().unwrap();
            ["text", "prose", "boolean", "number"].contains(&read)
        })
        .collect();
    for fields in [&mut ours, &mut theirs] {
        fields.sort();
        fields.dedup();
    }
    assert_eq!(ours, theirs);
}

/// What the incumbent makes of each of these was recorded.
#[test]
fn policies_are_listed_whole_or_not_at_all() {
    let returns = KINDS.iter().find(|kind| kind.name == "return").unwrap();
    let one = policy("return");
    let mut other = one.clone();
    other["returnPolicyId"] = "return-2".into();
    for (answer, count) in [
        (json!({ "total": 0 }), Some(0)),
        (json!({ "total": 0, "paymentPolicies": [] }), Some(0)),
        (
            json!({ "total": 2, "returnPolicies": [one, other] }),
            Some(2),
        ),
        (json!({ "total": 1, "returnPolicies": [one, other] }), None),
        (json!({ "total": 2, "returnPolicies": [one, one] }), None),
        (json!({ "returnPolicies": [] }), None),
        (json!({ "total": 1 }), None),
        (json!([]), None),
        (json!(null), None),
    ] {
        let listed = returns.listed(&answer).map(|listed| listed.len());
        assert_eq!(listed, count, "{answer}");
    }
    let incumbent = flat(LISTING_TS);
    for (kind, asked) in KINDS.iter().zip(["fulfillment", "payment", "return"]) {
        assert_eq!(
            kind.path(),
            format!("/sell/account/v1/{asked}_policy?marketplace_id=EBAY_US")
        );
    }
    for rule in [
        "`${api}/sell/account/v1/${type}_policy?marketplace_id=EBAY_US`",
        "`${api}${locationPath}?offset=${offset}&limit=${locationPageSize}`",
        "const locationPath = \"/sell/inventory/v1/location\"; const locationPageSize = 100;",
        "return readEbayProviderJson(response, 1048576);",
        "await readEbayProviderJson(response, 65536, true)",
        "if (offset === 0 && statesNone(page)) return { status: \"complete\", items: [] };",
        "Object.keys(page).every((key) => [\"locations\", \"href\", \"limit\", \"offset\"].includes(key)) && (page.limit === undefined || page.limit === locationPageSize) && (page.offset === undefined || page.offset === 0)",
    ] {
        assert!(incumbent.contains(rule), "{rule}");
    }
}

/// What the incumbent makes of each of these was recorded.
#[test]
fn locations_are_read_page_by_page_until_the_count_and_the_link_agree() {
    let some = |from: usize, count: usize| -> Vec<Value> {
        (from..from + count)
            .map(|at| location(&format!("w{at}")))
            .collect()
    };
    let whole = json!({ "total": 101, "next": "x", "locations": some(0, 100) });
    for (pages, count) in [
        (vec![json!({ "total": 0 })], Some(0)),
        (vec![json!({ "total": 0, "locations": [] })], Some(0)),
        (vec![json!({ "total": 1 })], None),
        // A seller without locations gets an empty list and no count.
        (vec![json!({ "locations": [] })], Some(0)),
        (
            vec![json!({ "locations": [], "href": "x", "limit": 100, "offset": 0 })],
            Some(0),
        ),
        (vec![json!({ "locations": [], "limit": 50 })], None),
        (vec![json!({ "locations": [], "limit": null })], None),
        (vec![json!({ "locations": [], "offset": 100 })], None),
        (vec![json!({ "locations": [], "next": "x" })], None),
        (vec![json!({ "locations": [], "warnings": [] })], None),
        (vec![json!({ "locations": some(0, 1) })], None),
        (vec![json!({})], None),
        (vec![whole.clone(), json!({ "locations": [] })], None),
        (vec![json!({ "total": 1, "locations": null })], None),
        (vec![json!({ "total": 0, "next": "x" })], None),
        (
            vec![json!({ "total": 1, "locations": some(0, 1) })],
            Some(1),
        ),
        (
            vec![json!({ "total": 1.0, "offset": 0, "limit": 100, "locations": some(0, 1) })],
            Some(1),
        ),
        (
            vec![json!({ "total": 1, "offset": 1, "locations": some(0, 1) })],
            None,
        ),
        (
            vec![json!({ "total": 1, "offset": null, "locations": some(0, 1) })],
            None,
        ),
        (
            vec![json!({ "total": 1, "limit": 50, "locations": some(0, 1) })],
            None,
        ),
        (
            vec![json!({ "total": 1, "limit": null, "locations": some(0, 1) })],
            None,
        ),
        (
            vec![json!({ "total": 2, "locations": [location("a"), location("a")] })],
            None,
        ),
        // More are to come after a page that is not full, or none after one that says so.
        (
            vec![json!({ "total": 2, "next": "x", "locations": some(0, 1) })],
            None,
        ),
        (
            vec![json!({ "total": 1, "next": "x", "locations": some(0, 1) })],
            None,
        ),
        (
            vec![json!({ "total": 101, "locations": some(0, 100) })],
            None,
        ),
        (
            vec![json!({ "total": 101, "locations": some(0, 101) })],
            None,
        ),
        (
            vec![
                whole.clone(),
                json!({ "total": 101, "offset": 100, "locations": some(100, 1) }),
            ],
            Some(101),
        ),
        (
            vec![
                whole.clone(),
                json!({ "total": 101, "locations": some(100, 1) }),
            ],
            None,
        ),
        (
            vec![
                whole.clone(),
                json!({ "total": 102, "offset": 100, "locations": some(100, 2) }),
            ],
            None,
        ),
        (
            vec![
                whole,
                json!({ "total": 101, "offset": 100, "locations": some(99, 1) }),
            ],
            None,
        ),
        (vec![json!({ "total": -1 })], None),
        (vec![json!({ "total": 0.5 })], None),
        (vec![json!([])], None),
        (vec![json!(null)], None),
    ] {
        let mut locations = Locations::default();
        let mut read = || {
            for (at, page) in pages.iter().enumerate() {
                assert_eq!(
                    locations.path(),
                    format!("/sell/inventory/v1/location?offset={}&limit=100", at * 100)
                );
                if locations.take(page)? {
                    return (at + 1 == pages.len()).then_some(());
                }
            }
            None
        };
        let read = read().map(|()| locations.listed.len());
        let totals: Vec<_> = pages.iter().map(|page| &page["total"]).collect();
        assert_eq!(read, count, "{totals:?}");
    }
}

/// What the incumbent makes of each of these was recorded.
#[test]
fn only_one_answer_says_that_a_location_is_gone() {
    let gone = json!({ "errorId": 25805, "domain": "API_INVENTORY", "category": "REQUEST" });
    let with = |name: &str, value: Value| {
        let mut error = gone.clone();
        error[name] = value;
        json!({ "errors": [error] })
    };
    for (answer, absent) in [
        (json!({ "errors": [gone] }), true),
        (with("message", json!("x")), true),
        (with("errorId", json!(25805.0)), true),
        (json!({ "errors": [gone, gone] }), false),
        (json!({ "errors": [] }), false),
        (json!({}), false),
        (json!([gone]), false),
        (with("errorId", json!("25805")), false),
        (with("errorId", json!(25806)), false),
        (with("domain", json!("API_ACCOUNT")), false),
        (with("category", json!("APPLICATION")), false),
    ] {
        assert_eq!(says_absent(&answer), absent, "{answer}");
    }
    assert_eq!(
        location_path("a b/c?\u{e9}\u{1f600}!~*'()").as_deref(),
        Some("/sell/inventory/v1/location/a%20b%2Fc%3F%C3%A9%F0%9F%98%80!~*'()")
    );
    for key in [".", ".."] {
        assert_eq!(location_path(key), None);
    }
    let incumbent = flat(LISTING_TS);
    for rule in [
        "if (item.errorId === 25805 && item.domain === \"API_INVENTORY\" && item.category === \"REQUEST\")",
        "if (key === \".\" || key === \"..\") throw new Error(\"incomplete\");",
    ] {
        assert!(incumbent.contains(rule), "{rule}");
    }
}

#[cfg(feature = "native-postgres")]
mod job {
    use super::*;
    use crate::postgres::*;
    use std::time::Duration;

    const CHECK_TS: &str = include_str!("../../setup-reconciliation.ts");
    const OBSERVATION_TS: &str = include_str!("../../setup-observation.ts");
    const SCHEDULE_TS: &str = include_str!("../../../read-model/setup-reconciliation-schedule.ts");
    const CONNECTION_TS: &str =
        include_str!("../../../read-model/setup-reconciliation-connection.ts");
    const SELECTION_TS: &str = include_str!("../../../read-model/setup-selection.ts");
    const JOBS_TS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");

    #[test]
    fn it_reads_and_writes_the_cycles_as_the_incumbent_does() {
        let schedule = flat(SCHEDULE_TS);
        let connection = flat(CONNECTION_TS);
        let (claim, _) = CLAIM.split_once("gen_random_uuid()").unwrap();
        let settled = flat(SETTLE);
        let written =
            &settled[settled.find("lease_id=NULL").unwrap()..settled.find("=$9").unwrap()];
        for (sql, incumbent) in [
            (LOCK_STREAM, &connection),
            (VERSION, &connection),
            (LOCK_POLICY, &schedule),
            (REVISE, &schedule),
            (
                &CYCLE.replace("lease_id IS NOT NULL", "lease_id,due_at,lease_until"),
                &schedule,
            ),
            (&claim.replace("$3", "$6"), &schedule),
            (written, &schedule),
            (SELECTION, &flat(SELECTION_TS)),
        ] {
            let sql = flat(sql);
            assert!(incumbent.contains(&sql), "{sql}");
        }
        for (rule, incumbent) in [
            (
                "AND NOT retired AND COALESCE(lease_until,due_at)<=$9 RETURNING lease_until",
                &schedule,
            ),
            (
                "`connection_id=$1 AND account_id=$2 AND setup_generation=$3 AND schedule_generation=$4 AND policy_revision=$5 AND attempt=$6 AND lease_id=$7 AND lease_until=$8 AND NOT retired`",
                &schedule,
            ),
            (
                "UPDATE channels_ebay_setup_cycles SET attempt=$9,schedule_generation=$10,due_at=$11,",
                &schedule,
            ),
            (
                "FROM decision WHERE ${claimPredicate} AND lease_until>decision.at",
                &schedule,
            ),
            ("WHERE ${claimPredicate} AND lease_until>$9", &schedule),
            (
                "const attempt = cycle.attempt + Number(!recovered);",
                &schedule,
            ),
            (
                &format!("new Date(at.getTime() + {HELD}),").replace("60000", "60_000"),
                &schedule,
            ),
            (
                "revision = JSON.stringify([active.documentId, active.streamVersion]);",
                &schedule,
            ),
            (
                "audit: { performedByUserId: \"usr_system\", forAccountId: opened.for_account_id },",
                &connection,
            ),
            (
                "streamId: `channels.ebay-seller-setup-eligibility-${work.target.connectionId}`,",
                &flat(CHECK_TS),
            ),
            (
                "sourceAttempt: work.attempt, resultOrdinal: 1,",
                &flat(CHECK_TS),
            ),
            (&format!("reasonCode: \"{REASON}\","), &flat(CHECK_TS)),
        ] {
            assert!(incumbent.contains(rule), "{rule}");
        }
        assert!(flat(RULES_TS).contains(&format!(
            "ebaySellerSetupFallbackRevision = \"{FALLBACK}\";"
        )));
    }

    #[test]
    fn it_keeps_the_incumbent_limits_and_a_claim_outlasts_its_pass() {
        let schedule = SetupCheck::SCHEDULE;
        assert!(schedule.valid());
        assert!(flat(JOBS_TS).contains(&format!("name: \"{}\", kind: \"job\",", schedule.name)));
        let observation = flat(OBSERVATION_TS);
        for rule in [
            format!("const maxReads = {REQUESTS};"),
            "signal: AbortSignal = AbortSignal.timeout(10_000),".into(),
            "maxReads - policyTypes.length".into(),
        ] {
            assert!(observation.contains(&rule), "{rule}");
        }
        assert_eq!(READING, Duration::from_secs(10));
        assert_eq!(LIST, 1_048_576);
        // Even where taking the claim, the last look before a request and recording wait
        // their longest for one statement each.
        let statement = Duration::from_secs(schedule.statement_seconds.get().into());
        assert!(READING + 3 * statement < schedule.pass_timeout);
        assert!(schedule.pass_timeout < Duration::from_millis(HELD.unsigned_abs()));
    }
}

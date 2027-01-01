use crate::{
    check::*,
    material::*,
    problems::{LOCATION, Problem, Reason, current, find, recorded, stops},
};
use chase_sets_channels_connection_health_runner::health::{self, Outcome};
use chase_sets_channels_ebay_setup_runner::Selection;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

const RULES_TS: &str = include_str!("../../../domain/setup-reconciliation.ts");
const MATERIAL_TS: &str = include_str!("../../../domain/setup-material.ts");
const LISTING_TS: &str = include_str!("../../setup-listing.ts");

/// The incumbent's rules this crate has its own copy of, each with the digest of its text
/// without line breaks and indentation. One that changes has to be read again, and its
/// change made here.
const RULES_OF: [(&str, &str, &str); 6] = [
    (
        "domain/setup-problems.ts",
        include_str!("../../../domain/setup-problems.ts"),
        "bf47578f9f4ad88c2fe2ff57f4bce50fc06add2a95b10015764493a6a1533992",
    ),
    (
        "domain/setup-reconciliation.ts",
        RULES_TS,
        "b6a3ba3d8942f422e262c8a0d0c30a9bafdbaff1ead20c0ad69130ea11e01d55",
    ),
    (
        "read-model/setup-problems.ts",
        include_str!("../../../read-model/setup-problems.ts"),
        "e08e5158d12fe5e5fdc6215d1315c0b60b1f9dfbe1f08b62f07250e774afab35",
    ),
    (
        "api/setup-health.ts",
        include_str!("../../setup-health.ts"),
        "b223fa2c97bb2c86c09b7899d3478e60feefba12570b36cf689a6f08d6a89794",
    ),
    (
        "api/setup-observation.ts",
        include_str!("../../setup-observation.ts"),
        "28ac19c7794c3d7c025063f3b351fd2cbd3035550c641740b6235903a779c22c",
    ),
    (
        "api/setup-reconciliation.ts",
        include_str!("../../setup-reconciliation.ts"),
        "aa5f695af29c160465417f4d32b9f62a4c977503cc088e33c4eab2240d2ec2f8",
    ),
];

#[test]
fn the_rules_are_the_incumbents() {
    let digest = |text: &str| -> String {
        let hash = Sha256::digest(flat(text).as_bytes());
        hash.iter().map(|byte| format!("{byte:02x}")).collect()
    };
    let changed: Vec<_> = RULES_OF
        .iter()
        .map(|(name, source, known)| (name, digest(source), known))
        .filter(|(_, now, known)| now != *known)
        .collect();
    assert_eq!(changed, []);
}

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
    let at = "2026-12-25T00:00:00.000Z";
    let fact = |found, problems: &[Problem]| check("fallback", 1).eligibility(found, problems, at);
    for (found, result, eligible) in [
        (Found::Current, "current", true),
        (Found::Broken, "attention-required", false),
        (Found::Unknown, "unknown", false),
    ] {
        assert_eq!(
            fact(found, &[]),
            json!({
                "schemaVersion": "ChannelSellerSetupEligibility/v1", "connectionId": "chn_1",
                "setupGeneration": 2, "scheduleGeneration": 3, "result": result,
                "eligible": eligible, "observedAt": at,
            })
        );
        assert!(RESULTS.contains(&result));
    }
    let problems = [
        problem("return", "return-1", Reason::Missing),
        problem(LOCATION, "warehouse-1", Reason::Unusable),
    ];
    assert_eq!(
        fact(Found::Broken, &problems)["problems"],
        json!([
            { "item": "return", "key": "return-1", "reason": "missing" },
            { "item": "location", "key": "warehouse-1", "reason": "unusable" },
        ])
    );
}

fn problem(item: &'static str, key: &str, reason: Reason) -> Problem {
    Problem {
        item,
        key: key.into(),
        reason,
    }
}

/// The digest of a problem is recorded from `setupHealthAnswer`.
#[test]
fn health_hears_of_a_problem_once_and_of_its_end() {
    let known = |state| health::Reason {
        reason_code: REASON.into(),
        generation: 1,
        fingerprint: "a".repeat(64),
        state,
        consecutive_failures: 1,
        trailing_failures: 1,
        opening: health::Opening {
            source_work_id: "b".repeat(64),
            source_attempt: 1,
            occurred_at: "2026-12-25T00:00:00.000Z".into(),
        },
        last_occurred_at: "2026-12-25T00:00:00.000Z".into(),
    };
    let setup = "752b9bd829d1bc9ed2b7af3b7479dbe21b53a275cdf1f638a1af523f90551afc";
    let this = "93ca5f1b2334cb395c4d92abca685d706a106effc335b02a12b5b4c30471bf42";
    let same = "a".repeat(64);
    let [open, failing, closed] = [
        health::State::Degraded,
        health::State::Failing,
        health::State::Closed,
    ]
    .map(known);
    let check = check("fallback", 2);
    for (found, known, told) in [
        (Found::Current, None, Some((Outcome::Success, setup))),
        (
            Found::Current,
            Some(&open),
            Some((Outcome::Success, &*same)),
        ),
        (
            Found::Current,
            Some(&closed),
            Some((Outcome::Success, &*same)),
        ),
        (Found::Broken, None, Some((Outcome::Failure, this))),
        (Found::Broken, Some(&open), None),
        (Found::Broken, Some(&failing), None),
        (Found::Broken, Some(&closed), Some((Outcome::Failure, this))),
        (Found::Unknown, None, None),
        (Found::Unknown, Some(&open), None),
    ] {
        let told = told.map(|(outcome, name)| (outcome, name.to_owned()));
        assert_eq!(check.told(found, known), told, "{found:?} {known:?}");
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
        for found in [Found::Current, Found::Broken] {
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

/// `coversOnlyMotors`, and a location that eBay has turned off. Whatever else a seller
/// changes there is no matter.
#[test]
fn what_no_card_can_be_listed_with_is_told_from_the_rest() {
    let [cards, motors] = ["ALL_EXCLUDING_MOTORS_VEHICLES", "MOTORS_VEHICLES"]
        .map(|name| json!({ "name": name, "default": true }));
    for kind in ["fulfillment", "payment", "return"] {
        for (types, usable) in [
            (json!([motors]), false),
            (json!([motors, motors]), false),
            (json!([motors, cards]), true),
            (json!([cards]), true),
            (json!([]), true),
        ] {
            let mut item = item(kind);
            item["categoryTypes"] = types.clone();
            let id = format!("{kind}-1");
            assert_eq!(listed(kind, item).unwrap()[&id], usable, "{kind} {types}");
        }
        let mut item = item(kind);
        item.as_object_mut().unwrap().remove("categoryTypes");
        item["name"] = "Another name".into();
        assert_eq!(listed(kind, item).unwrap(), usable([format!("{kind}-1")]));
    }
    for (status, on) in [("ENABLED", true), ("DISABLED", false), ("ANOTHER", true)] {
        let mut item = item("location");
        item["merchantLocationStatus"] = status.into();
        assert_eq!(listed("location", item).unwrap()["warehouse-1"], on);
    }
}

fn usable<const N: usize>(ids: [String; N]) -> Listed {
    ids.map(|id| (id, true)).into()
}

/// A choice whose policies are not in the order eBay is asked for them.
fn chosen(locations: &[&str]) -> Selection {
    let material = format!("v1:{}", "a".repeat(64));
    let policy = |kind: &str| json!({ "policyType": kind, "policyId": format!("{kind}-1"), "materialFingerprint": material });
    let policies = ["return", "fulfillment", "payment"].map(policy);
    let pairs = locations.iter().enumerate().map(|(at, key)| {
        json!({ "storageLocationId": format!("s{at}"), "merchantLocationKey": key, "materialFingerprint": material })
    });
    Selection::read(&json!({
        "connectionId": "chn_1", "setupGeneration": 2,
        "policies": policies,
        "locationPairs": pairs.collect::<Vec<_>>(),
    }))
    .unwrap()
}

#[test]
fn a_problem_is_named_once_in_the_order_the_seller_chose() {
    let whole = || {
        let policies = KINDS
            .iter()
            .map(|kind| (kind.name, usable([format!("{}-1", kind.name)])));
        let mut lists: HashMap<&str, Listed> = policies.collect();
        lists.insert(LOCATION, usable(["a".into(), "b".into()]));
        lists
    };
    let choice = chosen(&["b", "a", "b"]);
    assert_eq!(find(&choice, &whole()), []);

    let mut lists = whole();
    for kind in ["return", "payment", LOCATION] {
        lists.insert(kind, Listed::new());
    }
    lists
        .get_mut("fulfillment")
        .unwrap()
        .insert("fulfillment-1".into(), false);
    let problems = find(&choice, &lists);
    assert_eq!(
        problems,
        [
            problem("return", "return-1", Reason::Missing),
            problem("fulfillment", "fulfillment-1", Reason::Unusable),
            problem("payment", "payment-1", Reason::Missing),
            problem(LOCATION, "b", Reason::Missing),
            problem(LOCATION, "a", Reason::Missing),
        ]
    );
    // A list that was not read says nothing.
    lists.remove("return");
    lists.remove(LOCATION);
    assert_eq!(find(&choice, &lists), problems[1..3]);

    // A policy stops every location, and a location only itself.
    assert!(stops(&problems[..1], "a") && stops(&problems[3..4], "b"));
    assert!(!stops(&problems[3..4], "a") && !stops(&[], "a"));
}

/// As `ebay-seller-setup-observation.test.ts` has it.
#[test]
fn what_was_recorded_is_overruled_only_by_a_whole_list_that_has_the_item_again() {
    let whole = || {
        let policies = KINDS
            .iter()
            .map(|kind| (kind.name, usable([format!("{}-1", kind.name)])));
        let mut lists: HashMap<&str, Listed> = policies.collect();
        lists.insert(LOCATION, usable(["a".into()]));
        lists
    };
    let choice = chosen(&["a"]);
    let gone = || problem("payment", "payment-1", Reason::Missing);
    let is =
        |recorded: &[Problem], lists: &HashMap<&str, Listed>| current(recorded, &choice, lists);
    assert_eq!(is(&[gone()], &whole()), (vec![], true));
    assert_eq!(is(&[], &whole()), (vec![], false));
    // An empty list neither says nor begins that something is gone, and one that is not whole says nothing.
    let mut empty = whole();
    empty.insert("payment", Listed::new());
    assert_eq!(is(&[gone()], &empty), (vec![gone()], false));
    assert_eq!(is(&[], &empty), (vec![], false));
    let mut partial = whole();
    partial.remove("payment");
    assert_eq!(is(&[gone()], &partial), (vec![gone()], false));
    let mut motors = whole();
    motors.insert("payment", [("payment-1".into(), false)].into());
    let unusable = problem("payment", "payment-1", Reason::Unusable);
    assert_eq!(is(&[gone()], &motors), (vec![unusable], false));
    let off = problem(LOCATION, "a", Reason::Unusable);
    assert_eq!(is(&[off, gone()], &empty), (vec![gone()], true));
}

/// What the incumbent makes of each of these was recorded.
#[test]
fn what_a_check_recorded_is_read_as_the_incumbent_reads_it() {
    let found = [
        problem("payment", "payment-1", Reason::Unusable),
        problem(LOCATION, &"\u{1f600}".repeat(128), Reason::Missing),
    ];
    let at = "2026-12-25T00:00:00.000Z";
    let stored =
        |found, problems: &[Problem]| check("fallback", 1).eligibility(found, problems, at);
    for result in [Found::Broken, Found::Unknown] {
        assert_eq!(
            recorded(&stored(result, &found)).as_deref(),
            Some(&found[..])
        );
        assert_eq!(recorded(&stored(result, &[])), Some(Vec::new()));
    }
    assert_eq!(recorded(&stored(Found::Current, &[])), Some(Vec::new()));
    let known = stored(Found::Broken, &found);
    for (at, value, read) in [
        ("/setupGeneration", json!(1.0), true),
        ("/setupGeneration", json!(0), false),
        ("/scheduleGeneration", json!(1.5), false),
        ("/scheduleGeneration", json!("3"), false),
        (
            "/schemaVersion",
            json!("ChannelSellerSetupEligibility/v2"),
            false,
        ),
        ("/connectionId", json!(""), false),
        ("/connectionId", json!("a\nb"), false),
        ("/connectionId", json!("a".repeat(257)), false),
        ("/result", json!("changed"), false),
        ("/result", json!("current"), false),
        ("/eligible", json!(true), false),
        ("/eligible", json!(null), false),
        ("/observedAt", json!("2026-12-25T00:00:00Z"), true),
        ("/observedAt", json!("2026-12-25T00:00:00.1Z"), true),
        ("/observedAt", json!("2026-12-25T00:00:00.Z"), false),
        ("/observedAt", json!("2026-12-25T00:00:00.1234Z"), false),
        ("/observedAt", json!("2026-12-25T00:00:00+00:00"), false),
        ("/observedAt", json!("2026-12-25 00:00:00Z"), false),
        ("/observedAt", json!("2026-13-25T00:00:00Z"), false),
        ("/observedAt", json!("today"), false),
        ("/more", json!(1), false),
        ("/problems", json!(null), false),
        ("/problems", json!([]), false),
        ("/problems", json!({}), false),
        ("/problems/0/item", json!("shipping"), false),
        ("/problems/0/key", json!(""), false),
        ("/problems/0/key", json!("\u{1f600}".repeat(129)), false),
        ("/problems/0/reason", json!("gone"), false),
        ("/problems/0/more", json!(1), false),
        ("/problems/0", json!("payment-1"), false),
    ] {
        let mut stored = known.clone();
        let (parent, name) = at.rsplit_once('/').unwrap();
        let parent = stored.pointer_mut(parent).unwrap();
        match name.parse::<usize>() {
            Ok(index) => parent[index] = value.clone(),
            Err(_) => parent[name] = value.clone(),
        }
        assert_eq!(recorded(&stored).is_some(), read, "{at} {value}");
    }
    let many = |count| vec![found[0].clone(); count];
    assert!(recorded(&stored(Found::Broken, &many(1000))).is_some());
    assert!(recorded(&stored(Found::Broken, &many(1001))).is_none());
    // One that works has no problem, not even none.
    let mut current = stored(Found::Current, &[]);
    current["problems"] = json!([found[0].stored()]);
    assert_eq!(recorded(&current), None);
    for unreadable in [json!(null), json!([]), json!("current"), json!({})] {
        assert_eq!(recorded(&unreadable), None, "{unreadable}");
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
    for shape in KINDS
        .iter()
        .map(|kind| &kind.item)
        .chain([&crate::material::LOCATION])
    {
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
fn only_one_answer_says_that_an_item_is_gone() {
    let location = json!({ "errorId": 25805, "domain": "API_INVENTORY", "category": "REQUEST" });
    let policy = json!({ "errorId": 20404, "domain": "API_ACCOUNT", "category": "REQUEST" });
    let with = |error: &Value, name: &str, value: Value| {
        let mut error = error.clone();
        error[name] = value;
        json!({ "errors": [error] })
    };
    // Whether it says so of a location, and of a policy.
    for (answer, of_location, of_policy) in [
        (json!({ "errors": [location] }), true, true),
        (json!({ "errors": [policy] }), false, true),
        (with(&location, "message", json!("x")), true, true),
        (with(&policy, "message", json!("x")), false, true),
        (with(&location, "errorId", json!(25805.0)), true, true),
        (json!({ "errors": [location, location] }), false, false),
        (json!({ "errors": [policy, policy] }), false, false),
        (json!({ "errors": [] }), false, false),
        (json!({}), false, false),
        (json!([location]), false, false),
        (with(&location, "errorId", json!("25805")), false, false),
        (with(&location, "errorId", json!(25806)), false, false),
        (
            with(&location, "domain", json!("API_ACCOUNT")),
            false,
            false,
        ),
        (
            with(&location, "category", json!("APPLICATION")),
            false,
            false,
        ),
        (with(&policy, "errorId", json!(20403)), false, false),
        (
            with(&policy, "domain", json!("API_INVENTORY")),
            false,
            false,
        ),
        (
            with(&policy, "category", json!("APPLICATION")),
            false,
            false,
        ),
    ] {
        assert_eq!(says_absent(&answer, false), of_location, "{answer}");
        assert_eq!(says_absent(&answer, true), of_policy, "{answer}");
    }
    let odd = "a b/c?\u{e9}\u{1f600}!~*'()";
    let written = "a%20b%2Fc%3F%C3%A9%F0%9F%98%80!~*'()";
    assert_eq!(
        location_path(odd),
        Some(format!("/sell/inventory/v1/location/{written}"))
    );
    for kind in &KINDS {
        let one = format!("/sell/account/v1/{}_policy/{written}", kind.name);
        assert_eq!(kind.one(odd), Some(one));
    }
    for id in [".", ".."] {
        assert_eq!(location_path(id), None);
        assert_eq!(KINDS[0].one(id), None);
    }
    let incumbent = flat(LISTING_TS);
    for rule in [
        "const onePolicy = policyItemPath.test(pathname) && (response.status === 400 || response.status === 404);",
        "if (onePolicy || (response.status === 404 && pathname.startsWith(`${locationPath}/`))) {",
        "if (item.errorId === 25805 && item.domain === \"API_INVENTORY\" && item.category === \"REQUEST\")",
        "if (onePolicy && item.errorId === 20404 && item.domain === \"API_ACCOUNT\" && item.category === \"REQUEST\")",
        "if (key === \".\" || key === \"..\") throw new Error(\"incomplete\");",
        "if (id === \".\" || id === \"..\") throw new Error(\"incomplete\");",
        "return `${ebayHosts(environment).api}/sell/account/v1/${type}_policy/${encodeURIComponent(id)}`;",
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
    const PROBLEMS_TS: &str = include_str!("../../../read-model/setup-problems.ts");
    const JOBS_TS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");

    #[test]
    fn it_reads_and_writes_the_cycles_as_the_incumbent_does() {
        let schedule = flat(SCHEDULE_TS);
        let connection = flat(CONNECTION_TS);
        let claimed = CLAIM
            .replace("$3,", "$6,")
            .replace("gen_random_uuid()", "$7")
            .replace("$4::text::timestamptz", "$8");
        let (claimed, _) = claimed.split_once("WHERE").unwrap();
        let settled = flat(SETTLE)
            .replace("$7,", "$10,")
            .replace("$10::text::timestamptz", "$15::timestamptz")
            .replace("$8::text::timestamptz", "$11");
        let written = &settled
            [settled.find("schedule_generation=$10").unwrap()..settled.find("=$9").unwrap()];
        let due = DUE
            .replace("$2::text::timestamptz", "$2")
            .replace("$4::text", "$4");
        for (sql, incumbent) in [
            (LOCK_STREAM, &connection),
            (VERSION, &connection),
            (LOCK_POLICY, &schedule),
            (REVISE, &schedule),
            (
                &CYCLE.replace("lease_id IS NOT NULL", "lease_id,due_at,lease_until"),
                &schedule,
            ),
            (claimed, &schedule),
            (&due, &schedule),
            (written, &schedule),
            (SELECTION, &flat(SELECTION_TS)),
            (PROBLEMS, &flat(PROBLEMS_TS)),
            (
                &AGAIN.replace("$4::text::timestamptz", "$4::timestamptz"),
                &flat(PROBLEMS_TS),
            ),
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
                "UPDATE channels_ebay_setup_cycles SET attempt=$9,schedule_generation=$10,",
                &schedule,
            ),
            (
                &format!("new Date(completedAt.getTime() + {SOON}),").replace("60000", "60_000"),
                &schedule,
            ),
            (&format!("const dueAtOnce = {AT_ONCE};"), &flat(CHECK_TS)),
            (&format!("const triedPerPass = {TRIED};"), &flat(CHECK_TS)),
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
        assert!(TRYING + READING + 3 * statement < schedule.pass_timeout);
        assert!(schedule.pass_timeout < Duration::from_millis(HELD.unsigned_abs()));
    }
}

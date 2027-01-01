use super::*;
use serde_json::json;

const DELIVERY: &str = include_str!("../../draft-listing-delivery.ts");
const LANE: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
const REJECTED: Refusal = Refusal {
    code: "inventory-draft-unavailable:listing-rejected",
    permanent: false,
};
const UNAVAILABLE: Refusal = Refusal {
    code: "inventory-draft-unavailable:unexpected-failure",
    permanent: false,
};
const UNMEASURED: Refusal = Refusal {
    code: "inventory-draft-unavailable:shipping-measure-pending",
    permanent: false,
};
const CONFLICT: Refusal = Refusal {
    code: "inventory-draft-conflict:unexpected-failure",
    permanent: true,
};

#[test]
fn the_limits_are_the_incumbents() {
    for limit in [
        "ATTEMPTS_WHEN_REJECTED = 8;",
        "ATTEMPTS_WHEN_UNAVAILABLE = 84;",
        "ATTEMPTS_WHEN_UNMEASURED = 100;",
        "const unmeasured = diagnostic === \"shipping-measure-pending\";",
        "code === \"inventory-draft-conflict\" ? 1 : diagnostic === \"listing-rejected\" ? ATTEMPTS_WHEN_REJECTED : unmeasured ? ATTEMPTS_WHEN_UNMEASURED : ATTEMPTS_WHEN_UNAVAILABLE,",
        "maxBackoffMs: unmeasured ? MAX_UNMEASURED_BACKOFF_MS : MAX_BACKOFF_MS,",
        "const terminal = attempts >= classified.maxAttempts;",
        "CLAIM_TTL_MS = 60_000;",
        "MAX_BACKOFF_MS = 60 * 60 * 1_000;",
        "MAX_UNMEASURED_BACKOFF_MS = 24 * MAX_BACKOFF_MS;",
        "Math.min(maxBackoffMs, 1_000 * 2 ** Math.max(0, attempts - 1))",
    ] {
        assert!(flat(DELIVERY).contains(limit), "{limit}");
    }
}

#[test]
fn each_delivery_waits_twice_as_long_as_the_one_before() {
    let waits = |attempts: std::ops::RangeInclusive<i32>, refusal: Refusal| -> Vec<i64> {
        attempts
            .map(|attempts| wait_ms(attempts, refusal.code) / 1000)
            .collect()
    };
    let doubled = [1, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048];
    assert_eq!(waits(0..=12, UNAVAILABLE), doubled);
    assert_eq!(waits(0..=12, UNMEASURED), doubled);
    assert_eq!(waits(13..=14, UNAVAILABLE), [3600, 3600]);
    let (day, still) = (86_400, [4096, 8192, 16_384, 32_768, 65_536]);
    assert_eq!(waits(13..=17, UNMEASURED), still);
    assert_eq!(waits(18..=19, UNMEASURED), [day, day]);
    assert_eq!(wait_ms(i32::MAX, UNAVAILABLE.code), LONGEST_WAIT_MS);
    assert_eq!(wait_ms(i32::MAX, UNMEASURED.code), day * 1000);
}

#[test]
fn a_message_is_given_up_by_why_it_was_refused() {
    assert_eq!(refused(1, REJECTED), Outcome::Requeued(REJECTED.code));
    assert_eq!(refused(7, REJECTED), Outcome::Requeued(REJECTED.code));
    assert_eq!(refused(8, REJECTED), Outcome::Failed(REJECTED.code));
    assert_eq!(refused(9, REJECTED), Outcome::Failed(REJECTED.code));
    assert_eq!(
        refused(83, UNAVAILABLE),
        Outcome::Requeued(UNAVAILABLE.code)
    );
    assert_eq!(refused(84, UNAVAILABLE), Outcome::Failed(UNAVAILABLE.code));
    assert_eq!(refused(99, UNMEASURED), Outcome::Requeued(UNMEASURED.code));
    assert_eq!(refused(100, UNMEASURED), Outcome::Failed(UNMEASURED.code));
    assert_eq!(refused(1, CONFLICT), Outcome::Failed(CONFLICT.code));
}

/// A text with every run of whitespace as one space.
fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn delivered(attempts: i32, outcome: Outcome) -> Delivered {
    Delivered {
        message: "imr_1".into(),
        attempts,
        outcome,
    }
}

#[test]
fn a_refused_delivery_is_logged_in_the_incumbents_words() {
    for quiet in [Outcome::Accepted, Outcome::Lost] {
        assert_eq!(delivered(1, quiet).logged(), None);
    }
    let requeued = delivered(1, refused(1, REJECTED)).logged().unwrap();
    let failed = delivered(1, refused(1, CONFLICT)).logged().unwrap();
    assert_eq!((requeued.error, requeued.code), (false, REJECTED.code));
    assert_eq!((failed.error, failed.code), (true, CONFLICT.code));
    let lane = flat(LANE);
    let fields = "messageId: draftDeliveryResult.messageId, attempts: draftDeliveryResult.attempts, code: draftDeliveryResult.code,";
    for (level, line) in [("warn", requeued), ("error", failed)] {
        let (text, kind) = (line.text, line.kind);
        let written = format!("logger.{level}(\"{text}\", {{ type: \"{kind}\", {fields} }});");
        assert!(lane.contains(&written), "{written}");
    }
}

fn item() -> Value {
    json!({
        "itemId": "itm_1",
        "accountId": "acc_1",
        "catalogItemId": "cat_1",
        "productId": "cat_1::",
        "selectedOptions": [],
        "gradedCard": { "gradingCompany": "PSA" },
        "storageLocationId": "loc_1",
        "totalQuantity": 4,
        "acquisitionCostAmount": "7.50",
        "acquisitionCostCurrencyCode": "USD",
    })
}

/// A stream of these events, from its first version.
fn stream(events: &[(&str, Value)]) -> Vec<Event> {
    let event = |((kind, data), version): (&(&str, Value), i64)| {
        (version, format!("inventory.item.{kind}"), data.clone())
    };
    events.iter().zip(1..).map(event).collect()
}

#[test]
fn an_item_is_what_its_whole_stream_says() {
    let of = |events: &[(&str, Value)]| recorded(&stream(events), "itm_1", "acc_1");
    let answer = |total: i64, version: i64| {
        Some(json!({
            "gradedCard": { "gradingCompany": "PSA" },
            "catalogItemId": "cat_1",
            "productId": "cat_1::",
            "storageLocationId": "loc_1",
            "totalQuantity": total,
            "acquisitionCostAmount": "7.50",
            "acquisitionCostCurrencyCode": "USD",
            "streamVersion": version,
        }))
    };
    let created = ("created", item());
    let adjusted = |delta: i64| ("adjusted", json!({ "quantityDelta": delta }));
    assert_eq!(of(std::slice::from_ref(&created)), answer(4, 1));
    // Every event moves the version, and an adjustment the quantity.
    let events = [
        created.clone(),
        adjusted(3),
        ("offline-sale-recorded", json!({ "quantity": 2 })),
        ("stock-authority-claimed", json!({})),
        adjusted(-2),
    ];
    assert_eq!(of(&events), answer(5, 5));

    let raw = json!({
        "itemId": "itm_1", "accountId": "acc_1", "catalogItemId": "cat_1",
        "productId": "cat_1::", "storageLocationId": "loc_1", "totalQuantity": 1,
    });
    let raw = of(&[("created", raw)]).unwrap();
    for none in [
        "gradedCard",
        "acquisitionCostAmount",
        "acquisitionCostCurrencyCode",
    ] {
        assert_eq!(raw[none], Value::Null, "{none}");
    }

    let gap = [(1, "inventory.item.created".to_owned(), item())];
    let gap = [
        &gap[..],
        &[(
            3,
            "inventory.item.adjusted".to_owned(),
            json!({ "quantityDelta": 1 }),
        )],
    ]
    .concat();
    assert_eq!(recorded(&gap, "itm_1", "acc_1"), None);
    assert_eq!(recorded(&gap[1..], "itm_1", "acc_1"), None);
    for unread in [
        vec![],
        vec![adjusted(1), created.clone()],
        vec![created.clone(), ("renamed", json!({}))],
        vec![created.clone(), ("adjusted", json!({}))],
    ] {
        assert_eq!(of(&unread), None);
    }
    for (name, value) in [
        ("itemId", json!("itm_2")),
        ("accountId", json!("acc_2")),
        ("accountId", Value::Null),
        ("catalogItemId", Value::Null),
        ("productId", Value::Null),
        ("storageLocationId", Value::Null),
        ("totalQuantity", json!(1.5)),
    ] {
        let mut other = item();
        other[name] = value;
        assert_eq!(of(&[("created", other)]), None, "{name}");
    }
}

/// Each event the fold knows is one of the incumbent's, and it has no other.
#[test]
fn the_fold_knows_every_event_of_an_item() {
    const DOMAIN: &str = include_str!("../../../../inventory-items/domain/domain.ts");
    let evolver = DOMAIN
        .split("export const evolveInventoryItem")
        .nth(1)
        .unwrap();
    let evolver = evolver.split("\n};").next().unwrap();
    let cases: Vec<&str> = evolver.split("case \"").skip(1).collect();
    let known = [
        "inventory.item.created",
        "inventory.item.adjusted",
        "inventory.item.offline-sale-recorded",
        "inventory.item.stock-authority-claimed",
    ];
    assert_eq!(cases.len(), known.len());
    for (case, known) in cases.iter().zip(known) {
        assert!(case.starts_with(known), "{known}");
    }
}

/// Whitespace aside, each statement is one the incumbent runs.
#[cfg(feature = "native-postgres")]
#[test]
fn each_statement_is_the_incumbents() {
    let incumbent = flat(DELIVERY);
    for sql in [postgres::CLAIM, postgres::REFUSE, postgres::ACCEPT] {
        assert!(incumbent.contains(&flat(sql)), "{sql}");
    }
}

#[cfg(feature = "native-postgres")]
#[test]
fn a_refused_delivery_is_named_in_the_workers_reply() {
    use postgres::{JobPass, done};
    let reply = |delivered: Option<Delivered>| {
        let done = done(delivered.as_ref());
        let JobPass::Ran { due, ran, acted } = done.pass else {
            panic!("a pass that ran");
        };
        let name = |failed: &chase_sets_projection_runner::postgres::sweeps::Failed| {
            format!("{}={}", failed.item, failed.code.as_deref().unwrap_or("-"))
        };
        let failed: Vec<String> = done.failed.iter().map(name).collect();
        ((due, ran, acted), failed.join(" "))
    };
    let quiet = String::new;
    assert_eq!(reply(None), ((0, 0, 0), quiet()));
    let accepted = delivered(1, Outcome::Accepted);
    assert_eq!(reply(Some(accepted)), ((1, 1, 1), quiet()));
    let lost = delivered(1, Outcome::Lost);
    assert_eq!(reply(Some(lost)), ((1, 0, 0), quiet()));
    for (attempts, refusal, named) in [
        (3, REJECTED, "requeued.imr_1.3=listing-rejected"),
        (8, REJECTED, "failed.imr_1.8=listing-rejected"),
        (1, CONFLICT, "failed.imr_1.1=inventory-draft-conflict"),
    ] {
        let refused = delivered(attempts, refused(attempts, refusal));
        assert_eq!(reply(Some(refused)), ((1, 0, 0), named.to_owned()));
    }
}

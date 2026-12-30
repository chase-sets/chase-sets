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
const CONFLICT: Refusal = Refusal {
    code: "inventory-draft-conflict:unexpected-failure",
    permanent: true,
};

#[test]
fn the_limits_are_the_incumbents() {
    for limit in [
        "ATTEMPTS_WHEN_REJECTED = 8;",
        "ATTEMPTS_WHEN_UNAVAILABLE = 84;",
        "code === \"inventory-draft-conflict\" ? 1 : diagnostic === \"listing-rejected\" ? ATTEMPTS_WHEN_REJECTED : ATTEMPTS_WHEN_UNAVAILABLE,",
        "const terminal = attempts >= classified.maxAttempts;",
        "CLAIM_TTL_MS = 60_000;",
        "MAX_BACKOFF_MS = 60 * 60 * 1_000;",
        "Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.max(0, attempts - 1))",
    ] {
        assert!(flat(DELIVERY).contains(limit), "{limit}");
    }
}

#[test]
fn each_delivery_waits_twice_as_long_as_the_one_before() {
    let waits: Vec<i64> = (0..=13).map(|attempts| wait_ms(attempts) / 1000).collect();
    let doubled = [1, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, 3600];
    assert_eq!(waits, doubled);
    assert_eq!(wait_ms(i32::MAX), LONGEST_WAIT_MS);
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

#[test]
fn a_card_is_the_one_its_item_was_created_with() {
    let kind = "inventory.item.created";
    let card = json!({ "gradingCompany": "PSA" });
    let item = json!({ "itemId": "itm_1", "accountId": "acc_1", "gradedCard": card });
    let of = |kind, item: &Value| recorded(kind, item, "itm_1", "acc_1");
    assert_eq!(of(kind, &item), Some(card));
    let raw = json!({ "itemId": "itm_1", "accountId": "acc_1" });
    assert_eq!(of(kind, &raw), Some(Value::Null));
    assert_eq!(of("inventory.item.adjusted", &item), None);
    for other in [
        json!({ "itemId": "itm_2", "accountId": "acc_1" }),
        json!({ "itemId": "itm_1", "accountId": "acc_2" }),
        json!({ "itemId": "itm_1" }),
        Value::Null,
    ] {
        assert_eq!(of(kind, &other), None);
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

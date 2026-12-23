use super::*;
use serde_json::json;

const QUERIES_TS: &str = include_str!("../../../read-model/queries.ts");
const RUNTIME_TS: &str = include_str!("../../runtime.ts");
const DOMAIN_TS: &str = include_str!("../../../domain/domain.ts");
const HOLD_TS: &str = include_str!("../../../domain/review-hold.ts");
const COMMON_TS: &str = include_str!("../../../domain/common.ts");
const INTENTS_TS: &str = include_str!("../../../integrations/notifications/notification-intents.ts");
const JOBS_TS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");

const WRITTEN: &str = "2030-01-01T00:00:00.000Z";
const NOW: &str = "2030-01-15T00:01:00.000Z";

fn history(events: &[(&str, Value)]) -> Vec<Fact> {
    let fact = |(index, (kind, payload)): (usize, &(&str, Value))| Fact {
        id: format!("evt_{index}"),
        stream: review_stream("rev_1"),
        version: index as i64 + 1,
        position: index as i64 + 1,
        kind: format!("marketplace.review.{kind}"),
        payload: payload.clone(),
        recorded_at: WRITTEN.into(),
        occurred_at: WRITTEN.into(),
        trace_id: None,
    };
    events.iter().enumerate().map(fact).collect()
}

/// A submitted review with some of its members changed. Null removes one.
fn submitted(changes: Value) -> (&'static str, Value) {
    let mut data = json!({
        "reviewId": "rev_1", "orderId": "ord_1", "authorRole": "buyer", "rating": 5,
        "feedback": null, "submittedAt": WRITTEN, "reviewWindowExpiresAt": "2030-01-15T00:00:00.000Z",
    });
    let members = data.as_object_mut().unwrap();
    for (key, value) in changes.as_object().unwrap() {
        match value {
            Value::Null => members.remove(key),
            _ => members.insert(key.clone(), value.clone()),
        };
    }
    ("submitted", data)
}

#[test]
fn a_hidden_review_is_revealed_once_with_its_reason() {
    let hidden = submitted(json!({}));
    for (reason, name) in [
        (Reason::CounterpartSubmitted, "counterpart-submitted"),
        (Reason::WindowExpired, "window-expired"),
    ] {
        let events = reveal(&history(std::slice::from_ref(&hidden)), reason, NOW).unwrap();
        let [(kind, payload)] = events.as_slice() else {
            panic!("{events:?}");
        };
        assert_eq!(*kind, "marketplace.review.revealed");
        assert_eq!(
            js::stringify(payload),
            format!(r#"{{"reviewId":"rev_1","revealedAt":"{NOW}","reason":"{name}"}}"#)
        );
    }
    let quiet = |events: &[(&str, Value)]| {
        assert_eq!(
            reveal(&history(events), Reason::WindowExpired, NOW),
            Ok(vec![]),
            "{events:?}"
        );
    };
    quiet(&[hidden.clone(), ("withdrawn", json!({}))]);
    let seen = json!({ "revealedAt": NOW, "reason": "window-expired" });
    quiet(&[hidden, ("revealed", seen)]);
    // One from before the window existed was visible when it was submitted, also
    // without a time, which JavaScript reads as undefined and not as null.
    quiet(&[submitted(json!({ "reviewWindowExpiresAt": null }))]);
    quiet(&[submitted(
        json!({ "reviewWindowExpiresAt": null, "submittedAt": null }),
    )]);
}

#[test]
fn a_stored_null_time_leaves_a_review_hidden() {
    let hidden = |events: &[(&str, Value)]| {
        reveal(&history(events), Reason::WindowExpired, NOW)
            .unwrap()
            .len()
            == 1
    };
    let mut legacy = submitted(json!({ "reviewWindowExpiresAt": null }));
    legacy.1["submittedAt"] = Value::Null;
    assert!(hidden(&[legacy]));
    let blank = json!({ "revealedAt": null, "reason": "window-expired" });
    assert!(hidden(&[submitted(json!({})), ("revealed", blank)]));
}

#[test]
fn a_review_the_incumbent_cannot_read_is_refused() {
    let refused = |events: &[(&str, Value)]| {
        assert_eq!(
            reveal(&history(events), Reason::WindowExpired, NOW),
            Err(Stop::Poison),
            "{events:?}"
        );
    };
    refused(&[]);
    refused(&[submitted(json!({ "rating": 6 }))]);
    refused(&[submitted(json!({ "authorRole": "operator" }))]);
    refused(&[submitted(json!({})), ("renamed", json!({}))]);
    refused(&[submitted(json!({})), ("withdrawn", json!([]))]);
    // Without its id the incumbent reads undefined, and leaves it out.
    let events = reveal(
        &history(&[submitted(json!({ "reviewId": null }))]),
        Reason::WindowExpired,
        NOW,
    )
    .unwrap();
    assert_eq!(
        js::stringify(&events[0].1),
        format!(r#"{{"revealedAt":"{NOW}","reason":"window-expired"}}"#)
    );
}

#[test]
fn a_role_names_its_direction() {
    assert_eq!(direction("seller"), "seller-to-buyer");
    for other in ["buyer", " seller", ""] {
        assert_eq!(direction(other), "buyer-to-seller");
    }
    assert_eq!(role(" buyer\u{a0}"), Some(Role::Buyer));
    assert_eq!(role("seller"), Some(Role::Seller));
    assert_eq!(role("Buyer"), None);
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_statements_are_the_incumbent_text() {
    let source = QUERIES_TS.replace('\r', "").replace("${REVIEW_NUDGE_REMINDER_DELAY_DAYS} days", "7 days");
    assert!(COMMON_TS.contains("export const REVIEW_NUDGE_REMINDER_DELAY_DAYS = 7;"));
    for sql in [
        postgres::PAIRS,
        postgres::EXPIRED,
        postgres::REMINDERS,
        postgres::REMINDED,
    ] {
        let sql = sql
            .replace("$1::text::timestamptz", "$1::timestamptz")
            .replace("$4::text::timestamptz", "$4");
        assert_eq!(source.matches(&format!("`{sql}`,\n")).count(), 1, "{sql}");
    }
}

/// The incumbent's text this port was written from. A change there changes what
/// the sweeps write, so port it before moving its pin.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            QUERIES_TS,
            "export async function listPendingCounterpartPairs(",
            "\n}\n",
            0x4dab_7d0c_c6d3_3647,
        ),
        (
            QUERIES_TS,
            "export async function listPendingReviewsPastWindow(",
            "\n}\n",
            0xb836_c41e_d49e_c85a,
        ),
        (
            QUERIES_TS,
            "export async function getReviewOrderBuyerEmail(",
            "\n}\n",
            0xf4c6_d001_fcc8_6142,
        ),
        (
            QUERIES_TS,
            "export async function listReviewOpportunityReminderCandidates(",
            "\n}\n",
            0xe6df_87e9_ad82_2534,
        ),
        (
            QUERIES_TS,
            "export async function markReviewOpportunityReminderNotified(",
            "\n}\n",
            0x3bb7_a068_8737_fdbf,
        ),
        (
            DOMAIN_TS,
            "    case \"RevealReview\": {",
            "\n    case ",
            0x6e5f_65a5_ef20_7cb4,
        ),
        (
            DOMAIN_TS,
            "export const evolveReview",
            "\n};\n",
            0x8b23_7b72_35b8_a764,
        ),
        (
            HOLD_TS,
            "export function isReviewDirectionHeld",
            "\n}\n",
            0x148f_f263_f26d_99ff,
        ),
        (
            HOLD_TS,
            "export const evolveReviewHold",
            "\n};\n",
            0x8d77_f661_403d_a36a,
        ),
        (
            HOLD_TS,
            "export function reviewDirectionForAuthorRole",
            "\n}\n",
            0x0646_2da9_5b4d_cc59,
        ),
        (
            COMMON_TS,
            "export function normalizeReviewRole",
            "\n}\n",
            0x5ca6_2fbe_1c08_443c,
        ),
        (
            INTENTS_TS,
            "export function mapReviewReminderToNotification",
            "\n}\n",
            0x23b7_b002_5128_cf6c,
        ),
        (
            RUNTIME_TS,
            "function inferAuthorRoleFromEligibility",
            "\n}\n",
            0x0e28_2860_9465_ef32,
        ),
        (
            RUNTIME_TS,
            "  async function isDirectionHeld",
            "\n  async function recordReviewHold",
            0x7260_1878_709d_0398,
        ),
        (
            RUNTIME_TS,
            "    async sweepReviewWindowExpirations(",
            "\n    },\n",
            0xd934_d102_1d10_eab0,
        ),
        (
            RUNTIME_TS,
            "    async sweepReviewOpportunityReminders(",
            "\n    },\n",
            0xa18c_b683_be6b_4daa,
        ),
        (
            JOBS_TS,
            "const SYSTEM_CONTEXT",
            "\n};\n",
            0xa2a2_28da_8eb2_225b,
        ),
        (
            JOBS_TS,
            "        \"marketplace.review-window-sweep\",",
            "\n      ),\n",
            0xa4ed_940d_9299_b4ad,
        ),
        (
            JOBS_TS,
            "        \"marketplace.review-opportunity-reminder-sweep\",",
            "\n      ),\n",
            0xe9fd_dcfc_4020_9725,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let text = text.replace('\r', "");
            let start = text.find(from).unwrap();
            let end = start + text[start..].find(to).unwrap();
            let hash = text[start..end]
                .bytes()
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from}|{hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

use crate::history::{
    CREATED, Event, Incomplete, POLICY_KEY, PREFIX, REVISED, Record, Refusal, read, select,
};
use crate::policy::{Decoded, Malformed, Policy, decode};
use crate::window::*;
use crate::{Stop, locale_compare};
use chase_sets_projection_runner::time::{Parsed, iso, parse};
use serde_json::{Value, json};
use std::cmp::Ordering;
use std::sync::Arc;

fn at(text: &str) -> i64 {
    match parse(text) {
        Parsed::Ms(at) => at,
        _ => panic!("{text}"),
    }
}

/// An activated policy: one sale of a dollar in a month, three dollars disclosed.
fn raw() -> Value {
    json!({
        "activated": true, "currencyCode": "USD", "qualifyingTransactionCount": 1,
        "qualifyingGrossCents": "100", "disclosureGrossCents": "300", "windowMonths": 1,
        "lookbackMonths": 1, "comparisonIsInclusive": true, "saleUnit": "captured-order",
        "qualifyingGrossBasis": "item-gross", "refundTreatment": "exclude-refunded",
        "postCaptureCancellationTreatment": "exclude-cancelled",
        "mixedLineTreatment": "exclude-mixed",
        "unclassifiableTreatment": "exclude-unclassifiable",
        "classificationRules": [{ "source": "productId", "value": "card" }],
    })
}

fn with(changes: &[(&str, Value)]) -> Value {
    let mut raw = raw();
    for (key, value) in changes {
        raw[*key] = value.clone();
    }
    raw
}

fn policy(changes: &[(&str, Value)]) -> Arc<Policy> {
    decode(&with(changes)).unwrap().policy.unwrap()
}

#[test]
fn a_policy_decodes_as_the_incumbent_reads_it() {
    for (key, value, reads) in [
        ("activated", Value::Null, false),
        ("activated", json!("true"), false),
        ("currencyCode", json!("usd"), false),
        ("currencyCode", json!("USDX"), false),
        ("currencyCode", json!(""), false),
        ("qualifyingTransactionCount", json!(0), false),
        ("qualifyingTransactionCount", json!(1_000_000), true),
        ("qualifyingTransactionCount", json!(1_000_001), false),
        ("qualifyingTransactionCount", json!(2.0), true),
        ("qualifyingTransactionCount", json!(1.5), false),
        ("qualifyingTransactionCount", json!("1"), false),
        ("qualifyingGrossCents", json!(300), true),
        (
            "qualifyingGrossCents",
            json!("0000000000000000000000300"),
            true,
        ),
        ("qualifyingGrossCents", json!("301"), false),
        ("qualifyingGrossCents", json!("-1"), false),
        ("qualifyingGrossCents", json!(-1), false),
        ("qualifyingGrossCents", json!("1.0"), false),
        ("qualifyingGrossCents", json!(""), false),
        ("disclosureGrossCents", json!("999999999999"), true),
        ("disclosureGrossCents", json!("1000000000000"), false),
        ("disclosureGrossCents", json!("9".repeat(60)), false),
        ("windowMonths", json!(2), false),
        ("lookbackMonths", json!(60), true),
        ("lookbackMonths", json!(61), false),
        ("comparisonIsInclusive", json!(1), false),
        ("saleUnit", json!("order"), false),
        (
            "qualifyingGrossBasis",
            json!("item-gross-plus-shipping"),
            true,
        ),
        ("refundTreatment", json!("exclude"), false),
        (
            "postCaptureCancellationTreatment",
            json!("exclude-if-fully-refunded"),
            true,
        ),
        ("mixedLineTreatment", json!(true), false),
        (
            "unclassifiableTreatment",
            json!("count-unclassifiable"),
            true,
        ),
        ("classificationRules", json!([]), false),
        ("classificationRules", json!([[]]), false),
        (
            "classificationRules",
            json!([{ "source": "sku", "value": "card" }]),
            false,
        ),
        (
            "classificationRules",
            json!([{ "source": "productId", "value": "" }]),
            false,
        ),
        (
            "classificationRules",
            json!([{ "source": "gradedCard", "value": "PSA" }]),
            true,
        ),
    ] {
        let decoded = decode(&with(&[(key, value.clone())]));
        assert_eq!(decoded.is_ok(), reads, "{key} {value}");
    }
    assert_eq!(decode(&json!([])), Err(Malformed));
}

#[test]
fn only_an_activated_policy_must_be_whole() {
    let object = raw();
    for key in object
        .as_object()
        .unwrap()
        .keys()
        .filter(|key| *key != "activated")
    {
        let open = [(key.as_str(), Value::Null)];
        assert_eq!(decode(&with(&open)), Err(Malformed), "{key}");
        let inert = [open[0].clone(), ("activated", json!(false))];
        assert_eq!(decode(&with(&inert)).unwrap().policy, None, "{key}");
    }
    let inert = json!({ "activated": false, "lookbackMonths": 7 });
    let read = Decoded {
        lookback_months: Some(7),
        policy: None,
    };
    assert_eq!(decode(&inert), Ok(read));
}

#[test]
fn ids_compare_as_the_worker_s_locale_does() {
    for (left, right, order) in [
        ("a", "B", Ordering::Less),
        ("a", "A", Ordering::Less),
        ("aB", "Ab", Ordering::Less),
        ("_", "-", Ordering::Less),
        ("-", "0", Ordering::Less),
        ("9", "a", Ordering::Less),
        ("ab", "a", Ordering::Greater),
        ("pol_1", "pol_1", Ordering::Equal),
    ] {
        assert_eq!(locale_compare(left, right), Ok(order), "{left} {right}");
    }
    assert_eq!(locale_compare("a", "\u{e9}"), Err(Stop::Collation));
}

#[test]
fn months_clamp_to_the_last_day() {
    for (from, months, to) in [
        ("2025-01-31T23:59:59.999Z", 1, "2025-02-28T23:59:59.999Z"),
        ("2024-01-31T00:00:00.000Z", 1, "2024-02-29T00:00:00.000Z"),
        ("2024-02-29T01:02:03.004Z", -12, "2023-02-28T01:02:03.004Z"),
        ("2025-03-31T00:00:00.000Z", -1, "2025-02-28T00:00:00.000Z"),
        ("2025-11-30T00:00:00.000Z", 3, "2026-02-28T00:00:00.000Z"),
        ("2025-01-15T00:00:00.000Z", -61, "2019-12-15T00:00:00.000Z"),
        ("1970-01-01T00:00:00.000Z", -1, "1969-12-01T00:00:00.000Z"),
        ("1969-12-31T23:59:59.999Z", 2, "1970-02-28T23:59:59.999Z"),
    ] {
        let moved = iso(add_utc_months(at(from), months));
        assert_eq!(moved.as_deref(), Some(to), "{from} {months}");
    }
}

/// The nth event of a document, recorded on a day of June 2025.
fn event(position: i64, document: &str, version: i64, day: i64, payload: Value) -> Event {
    let mut whole = json!({
        "documentId": document, "policyKey": POLICY_KEY, "status": "active", "value": raw(),
        "effectiveFrom": "2025-01-01T00:00:00.000Z", "effectiveUntil": null,
    });
    for (key, value) in payload.as_object().unwrap() {
        whole[key] = value.clone();
    }
    Event {
        position,
        id: format!("evt_{position}"),
        stream: format!("{PREFIX}{document}"),
        version,
        kind: if version == 1 { CREATED } else { REVISED }.to_owned(),
        payload: whole,
        recorded_at: at("2025-06-01T00:00:00.000Z") + (day - 1) * DAY_MS,
    }
}

#[test]
fn a_history_must_be_whole() {
    let one = |change: &dyn Fn(&mut Event)| {
        let mut event = event(1, "a", 1, 1, json!({}));
        change(&mut event);
        read([event])
    };
    assert_eq!(one(&|_| {}).unwrap().len(), 1);
    // Another policy's event is only identified.
    let other = json!({ "policyKey": "risk.other", "status": 1 });
    assert_eq!(read([event(1, "a", 3, 1, other)]), Ok(Vec::new()));
    for (index, change) in [
        &(|event: &mut Event| event.version = 2) as &dyn Fn(&mut Event),
        &|event| event.kind = REVISED.to_owned(),
        &|event| event.id.clear(),
        &|event| event.stream = PREFIX.to_owned(),
        &|event| event.stream.push('b'),
        &|event| event.payload = json!([]),
        &|event| event.payload["policyKey"] = json!("Risk.other"),
        &|event| event.payload["policyKey"] = json!("risk"),
        &|event| event.payload["status"] = json!("draft"),
        &|event| event.payload["effectiveFrom"] = Value::Null,
        &|event| event.payload["effectiveUntil"] = json!("2025-01-01T00:00:00.000Z"),
        &|event| {
            drop(
                event
                    .payload
                    .as_object_mut()
                    .unwrap()
                    .remove("effectiveUntil"),
            )
        },
        &|event| drop(event.payload.as_object_mut().unwrap().remove("value")),
    ]
    .iter()
    .enumerate()
    {
        assert_eq!(one(change), Err(Incomplete), "{index}");
    }
    let gap = [
        event(1, "a", 1, 1, json!({})),
        event(2, "a", 3, 2, json!({})),
    ];
    assert_eq!(read(gap), Err(Incomplete));
}

fn history(events: Vec<Event>) -> Vec<Record> {
    read(events).unwrap()
}

type Chosen = (String, String, Vec<(String, bool)>);

/// The selected event, when its policy took over and those before it, on a day of June 2025.
fn chosen(records: &[Record], day: i64) -> Option<Chosen> {
    let tick = at("2025-06-01T00:00:00.000Z") + (day - 1) * DAY_MS;
    let known: Vec<Record> = records
        .iter()
        .filter(|r| r.recorded_at <= tick)
        .cloned()
        .collect();
    let selection = select(&known, tick, None).unwrap()?;
    let version: Value = serde_json::from_str(&selection.version).unwrap();
    let short = |at: i64| iso(at).unwrap()[..10].to_owned();
    let prior = selection.prior.iter();
    Some((
        version["eventId"].as_str().unwrap().to_owned(),
        short(selection.revision),
        prior.map(|s| (short(s.from), s.policy.is_some())).collect(),
    ))
}

#[test]
fn the_first_activation_reaches_back_and_a_revision_does_not() {
    let records = history(vec![
        event(1, "a", 1, 1, json!({ "value": { "activated": false } })),
        event(2, "a", 2, 5, json!({})),
        event(
            3,
            "a",
            3,
            9,
            json!({ "effectiveUntil": "2025-06-20T00:00:00.000Z" }),
        ),
        event(
            4,
            "a",
            4,
            9,
            json!({ "effectiveUntil": "2025-06-15T00:00:00.000Z" }),
        ),
    ]);
    let picked = |event: &str, from: &str, prior: &[(&str, bool)]| {
        let prior = prior
            .iter()
            .map(|(from, active)| ((*from).to_owned(), *active));
        Some((event.to_owned(), from.to_owned(), prior.collect()))
    };
    assert_eq!(chosen(&records, 2), None);
    assert_eq!(chosen(&records, 5), picked("evt_2", "2025-01-01", &[]));
    // Of one instant's two revisions the last counts.
    let first = [("2025-01-01", true)];
    assert_eq!(chosen(&records, 10), picked("evt_4", "2025-06-09", &first));
    assert_eq!(chosen(&records, 15), None);
}

#[test]
fn the_latest_document_wins_and_a_tie_goes_to_the_larger_id() {
    let started = json!({ "effectiveFrom": "2025-02-01T00:00:00.000Z" });
    let records = history(vec![
        event(1, "b", 1, 1, json!({})),
        event(2, "C", 1, 1, json!({})),
        event(3, "a", 1, 3, started),
    ]);
    assert_eq!(chosen(&records, 1).unwrap().0, "evt_2");
    assert_eq!(chosen(&records, 3).unwrap().0, "evt_3");
    let odd = history(vec![
        event(1, "b", 1, 1, json!({})),
        event(2, "\u{e9}", 1, 1, json!({})),
    ]);
    let tick = at("2025-06-02T00:00:00.000Z");
    let refused = Refusal::Stop(Stop::Collation);
    assert_eq!(select(&odd, tick, None).unwrap_err(), refused);
}

#[test]
fn a_stored_version_must_be_in_the_history_and_every_policy_decode() {
    let records = history(vec![
        event(1, "a", 1, 1, json!({ "value": { "activated": true } })),
        event(2, "a", 2, 5, json!({})),
    ]);
    let tick = at("2025-06-06T00:00:00.000Z");
    let refusal = |stored: Option<&str>| select(&records, tick, stored).unwrap_err();
    let version = records[0].identity();
    assert_eq!(
        version,
        "{\"policyKey\":\"platform-operations.seller-compliance-cohort\",\"documentId\":\"a\",\"eventId\":\"evt_1\",\"streamVersion\":1}"
    );
    // The first policy does not decode, and its interval came before.
    let reordered = r#"{"streamVersion":1.0,"eventId":"evt_1","documentId":"a","policyKey":"platform-operations.seller-compliance-cohort"}"#;
    for stored in [None, Some(version.as_str()), Some(reordered)] {
        assert_eq!(refusal(stored), Refusal::Decode(version.clone()));
    }
    let more = version.replace("}", ",\"more\":1}");
    for stored in ["", "null", "{}", &version.replace("evt_1", "evt_9"), &more] {
        assert_eq!(refusal(Some(stored)), Refusal::MissingPrior, "{stored}");
    }
}

fn sale(on: &str, cents: i64) -> Sale {
    Sale {
        payment: format!("pay_{}", on.len()),
        order: format!("ord_{cents}"),
        at: at(&format!("{on}T00:00:00.000Z")),
        currency: Some("USD".into()),
        sound: true,
        refunded: None,
        refund_cap: Some(cents),
        cancelled: false,
        net: Some(cents),
        fee: Some(0),
        shipping: Some(50),
        inputs: json!([{ "productId": "card" }]),
    }
}

fn input(sales: Vec<Sale>, on: &str, previous: Option<Previous>) -> Input {
    Input {
        sales,
        policy: policy(&[]),
        revision: at("2025-01-01T00:00:00.000Z"),
        prior: Vec::new(),
        at: at(on),
        previous,
    }
}

fn found(input: Input) -> Evaluation {
    evaluate(input, &|| false).unwrap()
}

fn day(on: &str) -> Option<i64> {
    Some(at(&format!("{on}T00:00:00.000Z")))
}

const MEMBER: Standing = Standing {
    member: true,
    disclosed: false,
};
const DISCLOSED: Standing = Standing {
    member: true,
    disclosed: true,
};

#[test]
fn a_seller_enters_discloses_leaves_and_returns() {
    let sales = || vec![sale("2025-05-12", 200), sale("2025-05-10", 100)];
    let entered = found(input(sales(), "2025-05-13T00:00:00.000Z", None));
    assert_eq!(entered.standing, DISCLOSED);
    assert_eq!(
        (entered.entry, entered.band),
        (day("2025-05-10"), day("2025-05-12"))
    );
    assert_eq!((entered.qualifying, entered.gross), (2, 300));
    let window = (day("2025-04-13").unwrap(), day("2025-05-13").unwrap());
    assert_eq!(entered.window, Some(window));
    // The first sale's own window ends before the run that holds both does.
    assert_eq!(entered.next, day("2025-06-10"));
    let named = transitions(OUTSIDE, None, &entered, at("2025-05-13T00:00:00.000Z"));
    let dated = [
        (ENTERED, entered.entry.unwrap()),
        (BAND_CHANGED, entered.band.unwrap()),
    ];
    assert_eq!(named, Ok(dated.to_vec()));

    let previous = Previous {
        standing: DISCLOSED,
        entry: day("2025-05-10"),
        exit: None,
        transition: day("2025-05-12"),
    };
    let lowered = found(input(sales(), "2025-06-11T00:00:00.000Z", Some(previous)));
    assert_eq!(
        (lowered.standing, lowered.entry),
        (MEMBER, day("2025-05-10"))
    );
    assert_eq!(lowered.band, day("2025-06-10").map(|at| at + 1));
    let left = found(input(sales(), "2025-07-01T00:00:00.000Z", Some(previous)));
    assert_eq!(
        (left.standing, left.entry, left.next),
        (OUTSIDE, None, None)
    );
    assert_eq!(left.exit, day("2025-06-12").map(|at| at + 1));

    // A return is dated at the sale that brought it about, after the exit.
    let mut back = sales();
    back.push(sale("2025-08-03", 300));
    let outside = Previous {
        standing: OUTSIDE,
        entry: None,
        exit: left.exit,
        transition: left.exit,
    };
    let back = found(input(back, "2025-08-04T00:00:00.000Z", Some(outside)));
    assert_eq!(back.standing, DISCLOSED);
    assert_eq!(
        (back.entry, back.band),
        (day("2025-08-03"), day("2025-08-03"))
    );
    // The incumbent dates nothing without an instant to look after.
    let undated = Previous {
        entry: None,
        transition: None,
        ..previous
    };
    let undated = input(sales(), "2025-07-01T00:00:00.000Z", Some(undated));
    assert_eq!(evaluate(undated, &|| false), Err(Stop::Evaluation));
    let late = input(sales(), "2025-07-01T00:00:00.000Z", Some(previous));
    assert_eq!(evaluate(late, &|| true), Err(Stop::Late));
}

#[test]
fn a_sale_counts_as_the_policy_treats_it() {
    let counted = |changes: &[(&str, Value)], change: &dyn Fn(&mut Sale)| {
        let mut sale = sale("2025-05-10", 100);
        change(&mut sale);
        let mut input = input(vec![sale], "2025-05-13T00:00:00.000Z", None);
        input.policy = policy(changes);
        let found = found(input);
        (found.qualifying, found.gross, found.unclassifiable)
    };
    let refunded = |sale: &mut Sale| sale.refunded = sale.refund_cap;
    let cancelled = |sale: &mut Sale| sale.cancelled = true;
    let mixed = |sale: &mut Sale| sale.inputs = json!([{ "productId": "card" }, {}]);
    let none = (0, 0, 0);
    assert_eq!(counted(&[], &|_| {}), (1, 100, 0));
    assert_eq!(counted(&[], &|sale| sale.currency = None), none);
    assert_eq!(counted(&[], &|sale| sale.sound = false), none);
    assert_eq!(counted(&[], &|sale| sale.net = None), none);
    assert_eq!(counted(&[], &refunded), none);
    assert_eq!(counted(&[], &cancelled), none);
    assert_eq!(counted(&[], &mixed), (0, 0, 1));
    assert_eq!(counted(&[], &|sale| sale.inputs = json!([])), (0, 0, 1));
    assert_eq!(counted(&[], &|sale| sale.inputs = json!({})), (0, 0, 1));
    let shipping = [("qualifyingGrossBasis", json!("item-gross-plus-shipping"))];
    assert_eq!(counted(&shipping, &|_| {}), (1, 150, 0));
    let refunds = [("refundTreatment", json!("count-refunded"))];
    assert_eq!(counted(&refunds, &refunded), (1, 100, 0));
    let part = [(
        "postCaptureCancellationTreatment",
        json!("exclude-if-fully-refunded"),
    )];
    assert_eq!(counted(&part, &cancelled), (1, 100, 0));
    let mix = [("mixedLineTreatment", json!("count-mixed"))];
    assert_eq!(counted(&mix, &mixed), (1, 100, 0));
    // An unclassifiable sale that counts is still reported.
    let all = [("unclassifiableTreatment", json!("count-unclassifiable"))];
    assert_eq!(counted(&all, &mixed), (1, 100, 1));
    let above = [("comparisonIsInclusive", json!(false))];
    assert_eq!(counted(&above, &|_| {}), none);
}

#[test]
fn a_rule_matches_a_line_as_the_incumbent_s_does() {
    for (source, value, line, matches) in [
        (
            "catalogItemId",
            "card",
            json!({ "catalogItemId": "card" }),
            true,
        ),
        (
            "catalogItemId",
            "card",
            json!({ "productId": "card" }),
            false,
        ),
        (
            "selectedOptionId",
            "opt",
            json!({ "selectedOptions": ["a", "opt"] }),
            true,
        ),
        (
            "selectedOptionId",
            "opt",
            json!({ "selectedOptions": [{ "optionId": "opt" }] }),
            true,
        ),
        (
            "selectedOptionId",
            "opt",
            json!({ "selectedOptions": [{ "id": "opt" }] }),
            true,
        ),
        (
            "selectedOptionId",
            "opt",
            json!({ "selectedOptions": [{ "value": "opt" }] }),
            true,
        ),
        (
            "selectedOptionId",
            "opt",
            json!({ "selectedOptions": [null, 1, []] }),
            false,
        ),
        (
            "selectedOptionId",
            "opt",
            json!({ "selectedOptions": "opt" }),
            false,
        ),
        ("gradedCard", "graded", json!({ "gradedCard": {} }), true),
        ("gradedCard", "true", json!({ "gradedCard": 0 }), true),
        (
            "gradedCard",
            "graded",
            json!({ "gradedCard": false }),
            false,
        ),
        ("gradedCard", "graded", json!({ "gradedCard": null }), false),
        ("gradedCard", "graded", json!({}), false),
        ("gradedCard", "PSA", json!({ "gradedCard": "PSA" }), true),
        (
            "gradedCard",
            "PSA",
            json!({ "gradedCard": { "gradingCompany": "PSA" } }),
            true,
        ),
        (
            "gradedCard",
            "PSA",
            json!({ "gradedCard": { "gradingCompany": "BGS" } }),
            false,
        ),
        ("gradedCard", "PSA", json!({ "gradedCard": true }), false),
        ("productId", "card", json!("card"), false),
    ] {
        let mut sale = sale("2025-05-10", 100);
        sale.inputs = json!([line]);
        let mut input = input(vec![sale], "2025-05-13T00:00:00.000Z", None);
        let rules = json!([{ "source": source, "value": value }]);
        input.policy = policy(&[("classificationRules", rules)]);
        assert_eq!(
            found(input).qualifying == 1,
            matches,
            "{source} {value} {line}"
        );
    }
}

#[test]
fn a_transition_is_dated_in_order_after_the_ledger_s_last() {
    let evaluation = |entry: Option<i64>, band: Option<i64>| Evaluation {
        standing: DISCLOSED,
        entry,
        band,
        exit: None,
        window: None,
        next: None,
        qualifying: 1,
        gross: 1,
        unclassifiable: 0,
    };
    let refused = Err(Stop::Evaluation);
    for (entry, band, ledger) in [
        (None, Some(2), None),
        (Some(1), None, None),
        (Some(1), Some(9), None),
        (Some(2), Some(1), None),
        (Some(1), Some(2), Some(1)),
    ] {
        assert_eq!(
            transitions(OUTSIDE, ledger, &evaluation(entry, band), 8),
            refused
        );
    }
    let both = transitions(OUTSIDE, Some(1), &evaluation(Some(2), Some(2)), 2);
    assert_eq!(both, Ok(vec![(ENTERED, 2), (BAND_CHANGED, 2)]));
    let band = transitions(MEMBER, Some(1), &evaluation(None, Some(2)), 2);
    assert_eq!(band, Ok(vec![(BAND_CHANGED, 2)]));
    assert_eq!(
        transitions(DISCLOSED, Some(9), &evaluation(None, None), 2),
        Ok(vec![])
    );
}

fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// Every file the port follows is pinned, so a change to any of them fails until
/// the port is revisited.
#[test]
fn the_port_follows_the_incumbent_files() {
    for (name, text, pin) in [
        (
            "cohort-window.ts",
            include_str!("../../../domain/cohort-window.ts"),
            0xe837_7246_6445_4301,
        ),
        (
            "seller-compliance-cohort-policy.ts",
            include_str!("../../../domain/seller-compliance-cohort-policy.ts"),
            0x1475_f4b2_1ea3_8fa9,
        ),
        (
            "cohort-evaluation-runtime.ts",
            include_str!("../../../api/cohort-evaluation-runtime.ts"),
            0xd42b_a569_d70d_ea88,
        ),
        (
            "cohort-store.ts",
            include_str!("../../cohort-store.ts"),
            0x99bb_9787_3a65_4f46,
        ),
        (
            "cohort-queries.ts",
            include_str!("../../cohort-queries.ts"),
            0xb587_04cb_6c38_d7ae,
        ),
        (
            "seller-compliance-sales/queries.ts",
            include_str!("../../../../seller-compliance-sales/read-model/queries.ts"),
            0x64a9_fe17_3f62_df23,
        ),
        (
            "policy-history-reader.ts",
            include_str!(
                "../../../../../../../infrastructure/platform-policy/policy-history-reader.ts"
            ),
            0x8505_1824_bfbd_ebe0,
        ),
    ] {
        assert_eq!(fnv(&text.replace("\r\n", "\n")), pin, "{name}");
    }
}

#[cfg(feature = "native-postgres")]
mod sql {
    use crate::history::{CREATED, PREFIX, REVISED};
    use crate::postgres::*;
    use chase_sets_projection_runner::postgres::job::Job;

    /// The incumbent's text without the casts that carry a bigint as text.
    fn plain(text: &str) -> String {
        let columns = ["version", "gross_cents", "MAX(change_sequence)"];
        let text = text.replace("\r\n", "\n");
        columns.iter().fold(text, |text, column| {
            text.replace(&format!("{column}::text"), column)
        })
    }

    #[test]
    fn the_statements_are_the_incumbents() {
        let queries = plain(include_str!("../../cohort-queries.ts"));
        for sql in [ENROL, SAVE, SELLERS, FAILURE] {
            assert!(queries.contains(&format!("`{sql}`")), "{sql}");
        }
        let store = plain(include_str!("../../cohort-store.ts"));
        for sql in [COHORT, LEDGER, INSERT, UPDATE, TRANSITION] {
            assert!(store.contains(&format!("`{sql}`")), "{sql}");
        }
        let sales = plain(include_str!(
            "../../../../seller-compliance-sales/read-model/queries.ts"
        ));
        assert!(sales.contains(&format!("`{SNAPSHOT}`")));
        // The page's own statement but for its columns, its cursor and its limit.
        let shared = |sql: &str| {
            let from = sql.find("FROM platform_operations_seller_compliance_sales\n     WHERE seller_account_id = $1").unwrap();
            let lines = sql[from..].split('\n').map(str::trim);
            lines
                .take(7)
                .filter(|line| !line.contains("$4"))
                .map(str::to_owned)
                .collect::<Vec<_>>()
        };
        let page = shared(&sales);
        assert_eq!(shared(SALES), page[..shared(SALES).len()]);
        let runtime = include_str!("../../../api/cohort-evaluation-runtime.ts");
        for (kind, detail) in [MISSING_PRIOR, POLICY_DECODE, EVALUATION_FAILED] {
            assert!(runtime.contains(&format!("\"{kind}\"")), "{kind}");
            assert!(runtime.contains(&format!("\"{detail}\"")), "{detail}");
        }
        for name in [CREATED, REVISED] {
            assert!(EVENTS.contains(&format!("'{name}'")), "{name}");
        }
        assert!(EVENTS.contains(&format!("LIKE '{PREFIX}%'")));
    }

    #[test]
    fn the_schedule_is_the_incumbent_s() {
        let schedule = CohortSweep::SCHEDULE;
        assert!(schedule.valid());
        assert!(schedule.name.starts_with(schedule.target));
        let worker = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
        assert!(worker.contains(&format!(
            "createScheduledJobRunner(\"{}\", 60_000,",
            schedule.name
        )));
        assert_eq!(INTERVAL_MS, 60_000);
        assert!(worker.contains("runTick({ limit: 100 })"));
    }
}

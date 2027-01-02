use super::*;
use crate::{
    offer::{
        ACCEPTED, BOUND, EVALUATED, Hold, PAUSED, PRICE_UPDATED, RESUMED, SUBMITTED, WITHDRAWN,
    },
    target::{Target, cents, evaluate},
};
use chase_sets_projection_runner::Fact;

const WORK_TS: &str = include_str!("../../managed-work.ts");
const RUNTIME_TS: &str = include_str!("../../../api/runtime.ts");
const AUTHORITY_TS: &str = include_str!("../../../api/managed-authority.ts");
const CODEC_TS: &str = include_str!("../../../domain/recovery-codec.ts");
const OFFER_TS: &str = include_str!("../../../domain/domain.ts");
const POLICY_TS: &str = include_str!("../../../../offer-policy/domain/domain.ts");
const HISTORY_TS: &str = include_str!("../../../../mutation-recovery/domain/history.ts");
const LOADER_TS: &str = include_str!("../../../../mutation-recovery/api/repository.ts");
const EVALUATE_TS: &str =
    include_str!("../../../../../../pricing/features/offer-targets/domain/evaluate.ts");
const PRICES_TS: &str =
    include_str!("../../../../../../pricing/features/offer-targets/read-model/queries.ts");
const FRESH_TS: &str =
    include_str!("../../../../../../pricing/features/market-estimates/domain/estimate-policy.ts");
const JOBS_TS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");

const NOW: &str = "2026-12-02T10:00:00.000Z";

fn ms(text: &str) -> i64 {
    let Parsed::Ms(ms) = time::parse(text) else {
        panic!("{text}");
    };
    ms
}

/// A stream of these facts, from version 1.
fn stream(facts: &[(&str, Value)]) -> Vec<Fact> {
    let fact = |(at, (kind, payload)): (usize, &(&str, Value))| Fact {
        id: format!("evt_{at}"),
        stream: "any".into(),
        version: at as i64 + 1,
        position: at as i64 + 7,
        kind: (*kind).into(),
        payload: payload.clone(),
        recorded_at: NOW.into(),
        occurred_at: NOW.into(),
        trace_id: None,
    };
    facts.iter().enumerate().map(fact).collect()
}

fn with(mut value: Value, changes: Value) -> Value {
    let (Value::Object(object), Value::Object(changes)) = (&mut value, changes) else {
        panic!("objects");
    };
    object.extend(changes);
    value
}

fn without(mut value: Value, key: &str) -> Value {
    value.as_object_mut().unwrap().remove(key).unwrap();
    value
}

fn submitted() -> Value {
    json!({
        "offerId": "off_1", "buyerAccountId": "acc_b", "catalogItemId": "cat_1",
        "productId": "cat_1::", "itemTitle": "Item", "itemSubtitle": null,
        "selectedOptions": [{ "dimensionId": "finish", "optionId": "foil" }],
        "productSummary": null, "priceAmount": "10.00", "priceCurrencyCode": "USD",
        "quantityRequested": 2,
        "shippingDestinationSnapshot": {
            "name": "Buyer", "line1": "1 Main", "line2": null, "city": "Chicago",
            "state": "IL", "postalCode": "60601", "country": "US",
        },
    })
}

fn bound() -> Value {
    json!({ "offerId": "off_1", "buyerAccountId": "acc_b", "policyId": "bop_1" })
}

fn moved() -> Value {
    json!({ "offerId": "off_1", "buyerAccountId": "acc_b", "at": NOW })
}

fn priced(amount: &str) -> Value {
    json!({
        "offerId": "off_1", "buyerAccountId": "acc_b", "priceAmount": amount,
        "priceCurrencyCode": "USD",
    })
}

fn evaluated(operation: &str, status: &str, reason: &str, version: i64) -> Value {
    json!({
        "offerId": "off_1", "policyId": "bop_1", "policyVersion": version,
        "operationId": operation, "status": status, "reason": reason, "evidence": {},
    })
}

fn managed(more: &[(&str, Value)]) -> Offer {
    let mut facts = vec![(SUBMITTED, submitted()), (BOUND, bound())];
    facts.extend_from_slice(more);
    offer::fold(&stream(&facts)).unwrap().unwrap()
}

fn audit() -> Value {
    json!({
        "schemaVersion": 1, "policyId": "bop_1", "buyerAccountId": "acc_b",
        "actorUserId": "usr_b", "operationId": "op", "requestHash": "a".repeat(64),
        "recordedAt": NOW,
    })
}

fn terms() -> Value {
    json!({
        "currency": "USD", "adjustmentBps": -1000,
        "offers": [{
            "offerId": "off_1", "offerVersion": 1, "catalogItemId": "cat_1",
            "productId": "cat_1::",
            "selectedOptions": [{ "dimensionId": "finish", "optionId": "foil" }],
            "quantity": 2, "maximumUnitItemAmount": "20.00",
        }],
    })
}

fn previewed(terms: Value) -> Value {
    with(
        audit(),
        json!({ "previewId": "b".repeat(64), "policyVersion": 1, "terms": terms }),
    )
}

fn authorized(terms: Value, revision: i64) -> Value {
    with(
        previewed(terms),
        json!({ "revision": revision, "consentedAt": NOW }),
    )
}

const CREATED: &str = "marketplace.offer-policy.created";
const PREVIEWED: &str = "marketplace.offer-policy.previewed";
const AUTHORIZED: &str = "marketplace.offer-policy.authorized";
const POLICY_PAUSED: &str = "marketplace.offer-policy.paused";

/// The policy these terms make, at version 3 and revision 1.
fn policy_of(terms: Value, more: &[(&str, Value)]) -> Policy {
    let mut facts = vec![
        (CREATED, audit()),
        (PREVIEWED, previewed(terms.clone())),
        (AUTHORIZED, authorized(terms, 1)),
    ];
    facts.extend_from_slice(more);
    Policy::fold(&stream(&facts)).unwrap()
}

fn price(amount: &str) -> Price {
    Price {
        version: "7".into(),
        amount: amount.into(),
        currency: "USD".into(),
        estimated: ms("2026-12-02T09:00:00.000Z"),
        fresh: ms("2026-12-03T09:00:00.000Z"),
    }
}

fn target(change: impl FnOnce(&mut Price)) -> Target {
    let mut price = price("12.00");
    change(&mut price);
    let (offer, policy) = (managed(&[]), policy_of(terms(), &[]));
    let selection = policy.admits(&offer).unwrap().unwrap();
    evaluate(&offer, &policy, selection, Some(&price), NOW).unwrap()
}

#[test]
fn work_is_claimed_for_a_minute_and_goes_on_after_the_last_offer_taken() {
    let requested = json!({
        "catalogItemId": "cat_1", "productId": "cat_1::", "kind": "recovery", "workId": "w",
        "afterOfferId": "", "status": "pending", "availableAt": NOW,
    });
    let work = Work::read(requested.clone());
    assert!(work.due(ms(NOW)));
    assert!(!work.due(ms(NOW) - 1));
    let until = "2026-12-02T10:01:00.000Z";
    let claimed = work.claimed(until);
    let expected = with(
        requested.clone(),
        json!({ "status": "claimed", "availableAt": until, "page": null }),
    );
    assert_eq!(claimed, expected);

    let taken = ["off_1".to_owned(), "off_2".to_owned()];
    let later = "2026-12-02T10:00:02.000Z";
    let progressed = work.progressed(2, &taken, false, later);
    let expected = with(
        requested,
        json!({
            "page": { "claimVersion": 2, "afterOfferId": "", "offerIds": taken },
            "afterOfferId": "off_2", "status": "pending", "availableAt": later,
        }),
    );
    assert_eq!(progressed, expected);

    // A page with no offer left keeps its place.
    let next = Work::read(progressed);
    assert_eq!(next.after.as_deref(), Some("off_2"));
    let done = next.progressed(4, &[], true, later);
    assert_eq!(done["afterOfferId"], "off_2");
    assert_eq!(
        done["page"],
        json!({ "claimVersion": 4, "afterOfferId": "off_2", "offerIds": [] })
    );
    assert_eq!(done["status"], "completed");
    assert!(!Work::read(done).due(i64::MAX));
}

#[test]
fn work_that_lacks_what_it_needs_is_due_and_closes_without_an_offer() {
    let requested = json!({
        "catalogItemId": "cat_1", "productId": "p", "workId": "w", "afterOfferId": "",
        "status": "pending", "availableAt": NOW,
    });
    let later = "2026-12-02T10:00:02.000Z";
    for key in ["catalogItemId", "productId", "afterOfferId", "status"] {
        let lacking = without(requested.clone(), key);
        let work = Work::read(lacking.clone());
        assert!(work.due(ms(NOW)), "{key}");
        assert!(!work.due(ms(NOW) - 1), "{key}");
        let page = json!({ "claimVersion": 2, "afterOfferId": "", "offerIds": [] });
        let mut expected = with(
            lacking,
            json!({ "page": page, "status": "completed", "availableAt": later }),
        );
        // What the work lacks stays absent, as `undefined` does in JSON.
        if key == "afterOfferId" {
            expected["page"] = without(expected["page"].clone(), key);
        }
        assert_eq!(work.progressed(2, &[], true, later), expected, "{key}");
    }
    // The projection already found it due, so a time that does not read is one.
    assert!(Work::read(without(requested.clone(), "availableAt")).due(0));
    for at in ["", "yesterday", "not a time"] {
        let work = Work::read(with(requested.clone(), json!({ "availableAt": at })));
        assert!(work.due(0), "{at}");
    }
}

#[test]
fn an_offer_is_folded_from_its_facts() {
    let offer = managed(&[]);
    assert_eq!(
        (offer.id.as_str(), offer.buyer.as_str()),
        ("off_1", "acc_b")
    );
    assert_eq!(offer.policy.as_deref(), Some("bop_1"));
    assert_eq!((offer.quantity, offer.price.as_str()), (2, "10.00"));
    assert!(offer.open);
    assert_eq!(offer.version, 2);

    let moved_on = managed(&[
        (PRICE_UPDATED, priced("11.50")),
        (
            EVALUATED,
            evaluated("op_1", "applied", "market-price-target", 3),
        ),
        (PAUSED, moved()),
    ]);
    assert_eq!(moved_on.price, "11.50");
    assert!(!moved_on.open);
    assert_eq!(moved_on.operations, ["op_1"]);
    assert!(managed(&[(PAUSED, moved()), (RESUMED, moved())]).open);
    assert!(!managed(&[(WITHDRAWN, moved())]).open);
    // Only the last fact holds an offer.
    let held = (
        EVALUATED,
        evaluated("op_1", "held", "market-price-stale", 3),
    );
    let hold = Hold {
        policy: "bop_1".into(),
        policy_version: 3,
        reason: "market-price-stale".into(),
    };
    assert_eq!(managed(std::slice::from_ref(&held)).hold, Some(hold));
    assert_eq!(managed(&[held, (RESUMED, moved())]).hold, None);

    assert_eq!(offer::fold(&[]), Ok(None));
    assert_eq!(offer::fold(&stream(&[(BOUND, bound())])), Ok(None));
    // Old submissions leave the currency out.
    let old = without(submitted(), "priceCurrencyCode");
    let old = offer::fold(&stream(&[(SUBMITTED, old)])).unwrap().unwrap();
    assert_eq!(old.currency, None);
}

#[test]
fn an_offer_whose_history_the_incumbent_refuses_is_refused() {
    let address = |change: Value| {
        let address = with(submitted()["shippingDestinationSnapshot"].clone(), change);
        with(
            submitted(),
            json!({ "shippingDestinationSnapshot": address }),
        )
    };
    let refused = [
        (SUBMITTED, with(submitted(), json!({ "offerId": "" }))),
        (
            SUBMITTED,
            with(submitted(), json!({ "productId": "p".repeat(1025) })),
        ),
        (SUBMITTED, with(submitted(), json!({ "priceAmount": "10" }))),
        (
            SUBMITTED,
            with(submitted(), json!({ "priceAmount": "10.000" })),
        ),
        (
            SUBMITTED,
            with(submitted(), json!({ "priceCurrencyCode": "usd" })),
        ),
        (
            SUBMITTED,
            with(submitted(), json!({ "quantityRequested": 1.5 })),
        ),
        (
            SUBMITTED,
            with(submitted(), json!({ "quantityRequested": 0 })),
        ),
        (
            SUBMITTED,
            with(
                submitted(),
                json!({ "selectedOptions": [{ "dimensionId": "a" }] }),
            ),
        ),
        (SUBMITTED, without(submitted(), "itemSubtitle")),
        (SUBMITTED, address(json!({ "city": null }))),
        (PRICE_UPDATED, without(priced("1.00"), "buyerAccountId")),
        (PAUSED, with(moved(), json!({ "at": "yesterday" }))),
        (BOUND, without(bound(), "policyId")),
        (EVALUATED, evaluated("op", "expired", "r", 1)),
        (EVALUATED, evaluated("op", "held", "", 1)),
        (EVALUATED, evaluated("op", "held", "r", 0)),
        ("marketplace.offer.renamed", json!({})),
    ];
    for (kind, payload) in refused {
        let history = stream(&[(SUBMITTED, submitted()), (kind, payload.clone())]);
        assert_eq!(offer::fold(&history), Err(Refused), "{kind} {payload}");
    }
    // Members the codec does not name pass, and times may carry an offset.
    let kept = [
        (
            SUBMITTED,
            with(submitted(), json!({ "sellerAccountId": 4 })),
        ),
        (SUBMITTED, address(json!({ "line2": 4 }))),
        (
            PAUSED,
            with(moved(), json!({ "at": "2026-12-02T10:00:00+05:30" })),
        ),
        // Its evidence is not checked: see the README.
        (ACCEPTED, json!({})),
    ];
    for (kind, payload) in kept {
        let history = stream(&[(SUBMITTED, submitted()), (kind, payload.clone())]);
        assert!(offer::fold(&history).is_ok(), "{kind} {payload}");
    }
}

#[test]
fn a_policy_admits_only_the_offer_it_was_granted() {
    let policy = policy_of(terms(), &[]);
    let offer = managed(&[]);
    assert_eq!(policy.admits(&offer).unwrap().unwrap()["offerId"], "off_1");
    let refused: [&dyn Fn(&mut Offer); 9] = [
        &|offer| offer.id = "off_2".into(),
        &|offer| offer.policy = Some("bop_2".into()),
        &|offer| offer.buyer = "acc_c".into(),
        &|offer| offer.open = false,
        &|offer| offer.currency = Some("CAD".into()),
        &|offer| offer.catalog_item = "cat_2".into(),
        &|offer| offer.product = "cat_1::foil".into(),
        &|offer| offer.quantity = 3,
        &|offer| offer.options = json!([]),
    ];
    for (at, change) in refused.iter().enumerate() {
        let mut other = offer.clone();
        change(&mut other);
        assert_eq!(policy.admits(&other), Ok(None), "{at}");
    }
    let at = |price: &str| {
        let offer = Offer {
            price: price.into(),
            ..offer.clone()
        };
        policy.admits(&offer).map(|selection| selection.is_some())
    };
    assert_eq!(at("20.00"), Ok(true));
    assert_eq!(at("20.01"), Ok(false));
    // Beyond the money range the incumbent throws instead.
    assert_eq!(at("10000000000.00"), Err(Refused));

    let paused = policy_of(terms(), &[(POLICY_PAUSED, audit())]);
    assert_eq!(paused.admits(&offer), Ok(None));
    let draft = Policy::fold(&stream(&[(CREATED, audit())])).unwrap();
    assert_eq!(draft.admits(&offer), Ok(None));
    assert!(Policy::fold(&stream(&[(CREATED, json!({}))])).is_err());
}

#[test]
fn a_hold_stands_while_the_consent_it_was_made_under_does() {
    let held = |version: i64| {
        let fact = evaluated("op_1", "held", "market-price-stale", version);
        managed(&[(EVALUATED, fact)])
    };
    // Version 3 grants revision 1, and version 5 revision 2.
    let policy = policy_of(terms(), &[(PREVIEWED, previewed(terms()))]);
    assert!(policy.still_holds(&held(3), "market-price-stale"));
    assert!(policy.still_holds(&held(4), "market-price-stale"));
    assert!(!policy.still_holds(&held(3), "market-price-unavailable"));
    assert!(!policy.still_holds(&held(2), "market-price-stale"));
    assert!(!policy.still_holds(&held(5), "market-price-stale"));
    assert!(!policy.still_holds(&managed(&[]), "market-price-stale"));
    let renewed = policy_of(
        terms(),
        &[
            (PREVIEWED, previewed(terms())),
            (AUTHORIZED, authorized(terms(), 2)),
        ],
    );
    assert!(!renewed.still_holds(&held(4), "market-price-stale"));
    assert!(renewed.still_holds(&held(5), "market-price-stale"));
}

#[test]
fn a_target_is_the_adjusted_price_up_to_the_buyers_maximum() {
    assert_eq!(target(|_| {}).amount, Ok("10.80".into()));
    // Rounded down to the cent, and capped.
    assert_eq!(
        target(|p| p.amount = "0.15".into()).amount,
        Ok("0.13".into())
    );
    assert_eq!(
        target(|p| p.amount = "22.23".into()).amount,
        Ok("20.00".into())
    );
    assert_eq!(
        target(|p| p.amount = "500.00".into()).amount,
        Ok("20.00".into())
    );
    assert_eq!(
        target(|p| p.currency = "usd".into()).amount,
        Ok("10.80".into())
    );
    let evidence = target(|_| {}).evidence;
    let expected = json!({
        "offerId": "off_1", "offerVersion": 2, "catalogItemId": "cat_1",
        "productId": "cat_1::",
        "selectedOptions": [{ "dimensionId": "finish", "optionId": "foil" }],
        "quantity": 2, "currency": "USD", "adjustmentBps": -1000,
        "maximumUnitItemAmount": "20.00", "policyRevision": 1,
        "marketPrice": {
            "catalogItemId": "cat_1", "productId": "cat_1::", "estimateVersion": "7",
            "amount": "12.00", "currencyCode": "USD",
            "estimatedAt": "2026-12-02T09:00:00.000Z",
            "freshUntil": "2026-12-03T09:00:00.000Z",
        },
        "evaluatedAt": NOW,
    });
    assert_eq!(evidence, expected);
}

#[test]
fn a_price_that_cannot_be_used_holds_the_offer() {
    let held = |change: &dyn Fn(&mut Price)| target(change).amount.unwrap_err();
    let invalid: [&dyn Fn(&mut Price); 11] = [
        &|p| p.currency = "US".into(),
        &|p| p.currency = "U1D".into(),
        &|p| p.amount = "0.00".into(),
        &|p| p.amount = "012.00".into(),
        &|p| p.amount = "NaN".into(),
        &|p| p.amount = "10000000000.00".into(),
        &|p| p.version = "0".into(),
        &|p| p.version = String::new(),
        &|p| p.version = "1".repeat(20),
        &|p| p.fresh = p.estimated,
        &|p| p.fresh = p.estimated + 336 * 3_600_000 + 1,
    ];
    for (at, change) in invalid.iter().enumerate() {
        assert_eq!(held(change), "market-price-invalid", "{at}");
    }
    assert_eq!(
        held(&|p| p.currency = "CAD".into()),
        "market-price-currency-mismatch"
    );
    assert_eq!(held(&|p| p.estimated = ms(NOW) + 1), "market-price-stale");
    assert_eq!(held(&|p| p.fresh = ms(NOW)), "market-price-stale");
    assert_eq!(held(&|p| p.amount = "0.01".into()), "target-below-minimum");
    // The edges of each that still count.
    let bounds: [&dyn Fn(&mut Price); 4] = [
        &|p| p.fresh = p.estimated + 336 * 3_600_000,
        &|p| p.estimated = ms(NOW),
        &|p| p.fresh = ms(NOW) + 1,
        &|p| p.version = "9".repeat(19),
    ];
    for change in bounds {
        assert_eq!(target(change).amount, Ok("10.80".into()));
    }
    let (offer, policy) = (managed(&[]), policy_of(terms(), &[]));
    let selection = policy.admits(&offer).unwrap().unwrap();
    let missing = evaluate(&offer, &policy, selection, None, NOW).unwrap();
    assert_eq!(missing.amount, Err("market-price-unavailable"));
    assert_eq!(missing.evidence["marketPrice"], Value::Null);
}

#[test]
fn an_offer_moves_to_its_target_or_is_held_once() {
    let policy = policy_of(terms(), &[]);
    let decided = |offer: &Offer, price: Option<&Price>| {
        let selection = policy.admits(offer).unwrap().unwrap();
        decide(offer, &policy, selection, "w_off_1", price, NOW).unwrap()
    };
    let twelve = price("12.00");
    let moved = decided(&managed(&[]), Some(&twelve));
    let kinds: Vec<_> = moved.iter().map(|(kind, _)| *kind).collect();
    assert_eq!(kinds, [PRICE_UPDATED, EVALUATED]);
    assert_eq!(moved[0].1, priced("10.80"));
    assert_eq!(
        without(moved[1].1.clone(), "evidence"),
        json!({
            "offerId": "off_1", "policyId": "bop_1", "policyVersion": 3,
            "operationId": "w_off_1", "status": "applied", "reason": "market-price-target",
        })
    );
    assert_eq!(moved[1].1["evidence"]["offerVersion"], 2);
    // Once that is written, nothing more is.
    assert_eq!(decided(&managed(&moved), Some(&twelve)), []);

    let held = decided(&managed(&[]), None);
    assert_eq!(held.len(), 1);
    assert_eq!(held[0].0, EVALUATED);
    assert_eq!(held[0].1["status"], "held");
    assert_eq!(held[0].1["reason"], "market-price-unavailable");
    let again = managed(&[held[0].clone()]);
    assert_eq!(decided(&again, None), []);
    // Another reason is a new hold.
    let mut stale = twelve;
    stale.fresh = ms(NOW);
    assert_eq!(decided(&again, Some(&stale)).len(), 1);
}

#[test]
fn an_offer_at_its_price_is_recorded_there_once_for_each_market_price() {
    let end = "2026-12-03T09:00:00.000Z";
    let agreed = |amount: &str, until: &str| {
        let evidence = json!({ "marketPrice": { "freshUntil": until } });
        json!([{
            "offerId": "off_1", "currentUnitItemAmount": "10.00",
            "result": { "status": "target", "unitItemAmount": amount, "evidence": evidence },
        }])
    };
    let consented = |outcomes: Value, more: &[(&str, Value)]| {
        let consent = with(authorized(terms(), 1), json!({ "outcomes": outcomes }));
        let mut facts = vec![(CREATED, audit()), (AUTHORIZED, consent)];
        facts.extend_from_slice(more);
        Policy::fold(&stream(&facts)).unwrap()
    };
    // The kinds one more turn writes at a target of 10.80.
    let writes = |policy: &Policy, facts: &[(&str, Value)]| {
        let mut all = vec![(PRICE_UPDATED, priced("10.80"))];
        all.extend_from_slice(facts);
        let offer = managed(&all);
        let selection = policy.admits(&offer).unwrap().unwrap();
        let twelve = price("12.00");
        let events = decide(&offer, policy, selection, "w", Some(&twelve), NOW).unwrap();
        if let [(EVALUATED, fact)] = events.as_slice() {
            assert_eq!(fact["status"], "applied");
            assert_eq!(fact["reason"], "market-price-target");
            assert_eq!(fact["evidence"]["marketPrice"]["freshUntil"], end);
        }
        let kinds: Vec<_> = events.iter().map(|(kind, _)| *kind).collect();
        assert!(kinds.is_empty() || kinds == [EVALUATED], "{kinds:?}");
        !kinds.is_empty()
    };
    let found = |revision: Value, until: Value| {
        let evidence = json!({
            "policyRevision": revision, "marketPrice": { "freshUntil": until },
        });
        let fact = evaluated("op", "applied", "market-price-target", 2);
        (EVALUATED, with(fact, json!({ "evidence": evidence })))
    };
    let plain = policy_of(terms(), &[]);

    // The buyer typed the price, and nothing says that it is the policy's.
    assert!(writes(&plain, &[]));
    // A record of this consent says so, while it is the offer's last fact and its
    // Market Price has not ended.
    let current = found(json!(1), json!(end));
    assert!(!writes(&plain, std::slice::from_ref(&current)));
    let resumed = [current.clone(), (PAUSED, moved()), (RESUMED, moved())];
    assert!(writes(&plain, &resumed));
    assert!(writes(&plain, &[found(json!(1), json!(NOW))]));
    assert!(!writes(
        &plain,
        &[found(json!(1), json!("2026-12-02T10:00:00.001Z"))]
    ));
    for until in [json!(null), json!("later"), json!(4)] {
        assert!(writes(&plain, &[found(json!(1), until)]));
    }
    for revision in [json!(2), json!("1"), json!(null)] {
        assert!(writes(&plain, &[found(revision, json!(end))]));
    }
    let mut other = current.clone();
    other.1["reason"] = json!("manual");
    assert!(writes(&plain, &[other]));
    let mut held = current.clone();
    held.1["status"] = json!("held");
    assert!(writes(&plain, std::slice::from_ref(&held)));

    // Before the first under this consent, what the buyer agreed to counts.
    let consent = consented(agreed("10.80", end), &[]);
    assert!(!writes(&consent, &[]));
    assert!(!writes(&consent, &resumed[1..]));
    assert!(!writes(&consent, &[found(json!(2), json!(NOW))]));
    assert!(writes(&consent, &[found(json!(1), json!(NOW))]));
    assert!(writes(&consent, &[held]));
    assert!(writes(&consented(agreed("10.80", NOW), &[]), &[]));
    assert!(writes(&consented(agreed("10.81", end), &[]), &[]));
    let mut elsewhere = agreed("10.80", end);
    elsewhere[0]["offerId"] = json!("off_2");
    assert!(writes(&consented(elsewhere, &[]), &[]));
    let unpriced = json!([{
        "offerId": "off_1", "currentUnitItemAmount": "10.00",
        "result": { "status": "held", "reason": "market-price-stale", "evidence": {} },
    }]);
    assert!(writes(&consented(unpriced, &[]), &[]));
    // Only the last consent, which may say nothing of the offer.
    let preview = with(previewed(terms()), json!({ "outcomes": [] }));
    let later = consented(agreed("10.80", end), &[(PREVIEWED, preview)]);
    assert!(!writes(&later, &[]));
    let renewed = [(AUTHORIZED, authorized(terms(), 2))];
    assert!(writes(&consented(agreed("10.80", end), &renewed), &[]));
}

#[test]
fn cents_are_read_as_the_incumbent_reads_them() {
    assert_eq!(cents("0.00"), Some(0));
    assert_eq!(cents("0010.05"), Some(1005));
    assert_eq!(cents("9999999999.99"), Some(999_999_999_999));
    for refused in [
        "10000000000.00",
        "1",
        "1.0",
        "1.000",
        ".50",
        "-1.00",
        "1,0.00",
        "",
    ] {
        assert_eq!(cents(refused), None, "{refused}");
    }
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_statements_are_the_incumbent_text() {
    use postgres::*;
    let source = WORK_TS.replace('\r', "");
    for sql in [
        CANDIDATE,
        OFFERS,
        BEGIN_RECOVERY,
        CURSOR,
        MANAGED,
        PENDING,
        ADVANCE,
    ] {
        let sql = sql
            .replace("last_stream_version::int8", "last_stream_version")
            .replace("$1::text::timestamptz", "$1")
            .replace(" generation,", " generation::text,")
            .replace(" FOR UPDATE", "");
        let quoted =
            ['`', '"'].map(|quote| source.matches(&format!("{quote}{sql}{quote}")).count());
        assert_eq!(quoted.iter().sum::<usize>(), 1, "{sql}");
    }
    let limit = format!("LIMIT {PAGE}`");
    assert!(OFFERS.ends_with(limit.trim_end_matches('`')));
    assert!(MANAGED.ends_with(limit.trim_end_matches('`')));
}

/// The incumbent's text this port was written from. A change there changes what
/// the jobs write, so port it before moving its pin.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            WORK_TS,
            "  async function enqueue(",
            "\n  }\n",
            0xb647_74f5_1f6c_aa74,
        ),
        (
            WORK_TS,
            "  async function run(",
            "\n  }\n",
            0x10ff_e3e6_c861_96fa,
        ),
        (
            WORK_TS,
            "  async function recover(",
            "\n  }\n",
            0x761c_4f97_e85c_7c7c,
        ),
        (
            RUNTIME_TS,
            "  async function applyManagedOffer(",
            "\n  }\n",
            0x7275_5624_82b4_911b,
        ),
        (
            RUNTIME_TS,
            "    applyManagedOfferPage: async (",
            "\n    },\n",
            0x9f95_d669_c7c1_a1c7,
        ),
        (
            AUTHORITY_TS,
            "  async function load(",
            "\n  }\n",
            0xaf96_9e72_b438_930f,
        ),
        (
            AUTHORITY_TS,
            "  function request(",
            "\n  }\n",
            0x9c49_c9f6_fbbf_439a,
        ),
        (
            AUTHORITY_TS,
            "export function isCurrentEvidence(",
            "\n}\n",
            0x0293_ffcd_552d_75d6,
        ),
        (
            AUTHORITY_TS,
            "  function isConfirmed(",
            "\n  }\n",
            0xd1cc_1183_1b40_8c7b,
        ),
        (
            AUTHORITY_TS,
            "  function guard(",
            "\n  }\n",
            0xcb23_eb57_736a_9c9e,
        ),
        (
            AUTHORITY_TS,
            "  function hasSameConsentRevision(",
            "\n  }\n",
            0x286b_a51d_7cad_ec95,
        ),
        (
            CODEC_TS,
            "const id = z",
            "\n} satisfies",
            0xbba5_8d47_fd45_416a,
        ),
        (
            OFFER_TS,
            "export function decideManagedMarketplaceOffer(",
            "\n}\n",
            0xcb14_7ad2_5f5b_10aa,
        ),
        (
            OFFER_TS,
            "    case \"UpdateOfferPrice\": {",
            "\n    }\n",
            0xaffc_814e_9e76_12c4,
        ),
        (
            OFFER_TS,
            "export const evolveMarketplaceOffer",
            "\n};\n",
            0x19d9_d8ee_955a_59c9,
        ),
        (
            POLICY_TS,
            "export function assertBuyerOfferPolicySelection(",
            "\n}\n",
            0x1600_0328_4706_c689,
        ),
        (
            POLICY_TS,
            "export function evolveBuyerOfferPolicy(",
            "\n}\n",
            0xdc3b_0697_20aa_d920,
        ),
        (
            POLICY_TS,
            "export function assertBuyerOfferPolicyAdmission(",
            "\n}\n",
            0x1301_55e2_387d_cf6c,
        ),
        (
            HISTORY_TS,
            "export const MAX_MARKETPLACE_RECOVERY_HISTORY_EVENTS",
            ";\n",
            0xd0ed_0172_0f05_8578,
        ),
        (
            LOADER_TS,
            "export function marketplaceRecoveryLoader",
            "\n}\n",
            0xe5c1_94f4_4f04_150a,
        ),
        (
            EVALUATE_TS,
            "function instant(",
            "\n}\n",
            0xb26a_9a7a_9495_342e,
        ),
        (
            EVALUATE_TS,
            "export function evaluateBuyerOfferTarget(",
            "\n}\n",
            0x86d8_b4fe_2c50_267a,
        ),
        (
            PRICES_TS,
            "export async function loadBuyerOfferMarketPrices(",
            "\n}\n",
            0xb419_eb73_167b_457c,
        ),
        (
            FRESH_TS,
            "export const MAX_MARKET_ESTIMATE_FRESH_HOURS",
            ";\n",
            0x6d12_70a8_5a5f_a0db,
        ),
        (
            JOBS_TS,
            "const SYSTEM_CONTEXT",
            "\n};\n",
            0xa2a2_28da_8eb2_225b,
        ),
        (
            JOBS_TS,
            "      createScheduledJobRunner(\"marketplace.managed-offer-work\"",
            "\n      ),\n",
            0x444b_396c_ef1d_0ea8,
        ),
        (
            JOBS_TS,
            "      createScheduledJobRunner(\"marketplace.managed-offer-recovery\"",
            "\n      ),\n",
            0xb72f_5404_6f8d_4246,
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

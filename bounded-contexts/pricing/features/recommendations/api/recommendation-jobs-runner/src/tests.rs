use super::{
    apply::{
        self, CREATE, Chosen, Command, End, Outcome, Request, Settled, Told, dismissed_message,
        plan,
    },
    recommendation::{PROPOSED, Proposal, Refused, Stream, stream},
    refresh::{Candidate, Counts, Money, Step, Unread, left},
};
use chase_sets_marketplace_listing_command_runner::{Creation, Decision, Listed, Price, Sent};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

const RUNTIME_TS: &str = include_str!("../../runtime.ts");
const DOMAIN_TS: &str = include_str!("../../../domain/domain.ts");
const QUERIES_TS: &str = include_str!("../../../read-model/queries.ts");
const SCHEMA_TS: &str = include_str!("../../../read-model/schema.ts");
const JOBS_TS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
const ESTIMATE_TS: &str =
    include_str!("../../../../../../../contracts/market-estimate-display/index.ts");

const NOW: &str = "2030-01-15T10:00:00.000Z";
/// `NOW` in milliseconds.
const NOW_MS: i64 = 1_894_701_600_000;

fn row(value: Value) -> Map<String, Value> {
    value.as_object().unwrap().clone()
}

/// A listing of the first statement, without anything to go by.
fn listing() -> Value {
    json!({
        "action_type": "active-listing-price-update",
        "seller_account_id": "acc_1",
        "catalog_catalog_item_id": "cat_1",
        "product_id": "cat_1::",
        "listing_id": "lst_1",
        "inventory_item_id": "inv_1",
        "current_price_amount": "10.00",
        "current_price_currency_code": "USD",
        "current_price_source_version": 3,
        "quantity_cap": 2,
        "market_estimate_amount": null,
        "market_estimate_currency_code": null,
        "market_estimate_fresh_until": null,
        "competitor_price_amount": null,
        "competitor_price_currency_code": null,
        "offer_price_amount": null,
        "offer_price_currency_code": null,
    })
}

/// Stock of the second statement, with an offer to go by.
fn stock() -> Value {
    json!({
        "seller_account_id": "acc_1",
        "catalog_catalog_item_id": "cat_1",
        "product_id": "cat_1::",
        "inventory_item_id": "inv_1",
        "available_quantity": 4,
        "market_estimate_amount": null,
        "market_estimate_currency_code": null,
        "market_estimate_fresh_until": null,
        "competitor_price_amount": null,
        "competitor_price_currency_code": null,
        "offer_price_amount": "7.00",
        "offer_price_currency_code": "USD",
    })
}

fn with(mut value: Value, changes: Value) -> Value {
    let fields = value.as_object_mut().unwrap();
    fields.extend(changes.as_object().unwrap().clone());
    value
}

fn listed(changes: Value) -> Step {
    let row = row(with(listing(), changes));
    Candidate::listed(&row, NOW).unwrap().unwrap().step()
}

fn proposal(step: Step) -> Proposal {
    match step {
        Step::Propose(proposal) => *proposal,
        other => panic!("{other:?}"),
    }
}

fn proposed(changes: Value) -> Proposal {
    proposal(listed(changes))
}

#[test]
fn a_fresh_estimate_goes_before_a_competitor_and_that_before_an_offer() {
    let anchors = json!({
        "market_estimate_amount": "20.00", "market_estimate_currency_code": "USD",
        "market_estimate_fresh_until": NOW,
        "competitor_price_amount": "8.00", "competitor_price_currency_code": "USD",
        "offer_price_amount": "7.00", "offer_price_currency_code": "USD",
    });
    let from_estimate = proposed(anchors.clone());
    assert_eq!(
        from_estimate,
        Proposal {
            recommendation: "rec_acc_1_active_listing_price_update_lst_1".into(),
            catalog_item: "cat_1".into(),
            seller: "acc_1".into(),
            action: "active-listing-price-update".into(),
            listing: Some("lst_1".into()),
            inventory_item: Some("inv_1".into()),
            market_price: 20.0,
            currency: "USD".into(),
            signal: "market-estimate",
            current_price: Some(10.0),
            list: 19.99,
            reason: "Priced one cent below the fresh Market Price estimate.",
            quantity_cap: Some(2),
        }
    );
    // One a millisecond past its time is no estimate, not even for its currency.
    let stale = with(
        anchors,
        json!({ "market_estimate_fresh_until": "2030-01-15T09:59:59.999Z",
            "market_estimate_currency_code": "EUR" }),
    );
    let from_competitor = proposed(stale.clone());
    assert_eq!(
        (
            from_competitor.signal,
            from_competitor.market_price,
            from_competitor.list,
            from_competitor.reason
        ),
        (
            "competition",
            8.0,
            7.99,
            "Priced one cent below the lowest competing active listing."
        )
    );
    let none = json!({ "competitor_price_amount": null, "competitor_price_currency_code": null });
    let from_offer = proposed(with(stale, none));
    assert_eq!(
        (
            from_offer.signal,
            from_offer.market_price,
            from_offer.list,
            from_offer.reason
        ),
        (
            "offer",
            7.0,
            7.0,
            "Matched to the highest submitted buyer offer."
        )
    );
    assert_eq!(listed(json!({})), Step::Unpriced);
}

#[test]
fn a_recommended_price_is_at_least_a_cent_and_left_alone_when_listed() {
    let competitor = |amount: &str, current: &str| {
        listed(json!({
            "competitor_price_amount": amount, "competitor_price_currency_code": "USD",
            "current_price_amount": current,
        }))
    };
    assert_eq!(competitor("10.01", "10.00"), Step::Priced);
    assert_eq!(competitor("0.02", "0.01"), Step::Priced);
    for amount in ["0.01", "0.00"] {
        assert_eq!(proposal(competitor(amount, "5.00")).list, 0.01);
    }
    // 1.13 - 0.01 is a double just below 1.12.
    assert_eq!(proposal(competitor("1.13", "5.00")).list, 1.12);
    assert_eq!(competitor("NaN", "5.00"), Step::Unpriced);
}

#[test]
fn prices_in_currencies_that_do_not_agree_recommend_nothing() {
    let offer = json!({ "offer_price_amount": "7.00", "offer_price_currency_code": "USD" });
    assert!(matches!(listed(offer.clone()), Step::Propose(_)));
    for changes in [
        json!({ "current_price_currency_code": null }),
        json!({ "current_price_currency_code": "usd", "offer_price_currency_code": "usd" }),
        json!({ "current_price_currency_code": "EUR" }),
        json!({ "current_price_source_version": 0 }),
        json!({ "offer_price_currency_code": null }),
        json!({ "competitor_price_currency_code": "USD" }),
        json!({ "competitor_price_amount": "6.00", "competitor_price_currency_code": "EUR" }),
    ] {
        let step = listed(with(offer.clone(), changes.clone()));
        assert_eq!(step, Step::Unpriced, "{changes}");
    }
}

#[test]
fn stock_left_to_list_is_proposed_as_a_draft() {
    let read = |changes: Value| Candidate::unlisted(&row(with(stock(), changes)), NOW);
    let draft = proposal(read(json!({})).unwrap().unwrap().step());
    assert_eq!(
        draft,
        Proposal {
            recommendation: "rec_acc_1_draft_listing_create_inv_1".into(),
            catalog_item: "cat_1".into(),
            seller: "acc_1".into(),
            action: "draft-listing-create".into(),
            listing: None,
            inventory_item: Some("inv_1".into()),
            market_price: 7.0,
            currency: "USD".into(),
            signal: "offer",
            current_price: None,
            list: 7.0,
            reason: "Matched to the highest submitted buyer offer.",
            quantity_cap: Some(4),
        }
    );
    assert_eq!(read(json!({ "available_quantity": 0 })), Ok(None));
    // It goes by the first currency any anchor names, which the others must be in.
    let mixed =
        json!({ "competitor_price_amount": "9.00", "competitor_price_currency_code": "EUR" });
    assert_eq!(read(mixed).unwrap().unwrap().step(), Step::Unpriced);
    let none = json!({ "offer_price_amount": null, "offer_price_currency_code": null });
    assert_eq!(read(none).unwrap().unwrap().step(), Step::Unpriced);
    assert_eq!(read(json!({ "seller_account_id": null })), Err(Unread));
    assert_eq!(read(json!({ "available_quantity": "4" })), Err(Unread));
}

#[test]
fn a_recommendation_is_named_by_its_seller_action_and_target() {
    let step = listed(json!({
        "seller_account_id": "Acc--1", "listing_id": "_LST.\u{c9}2_\u{212a}_",
        "offer_price_amount": "7.00", "offer_price_currency_code": "USD",
    }));
    // The Kelvin sign is a k in lower case.
    let name = "rec_acc_1_active_listing_price_update_lst_2_k";
    assert_eq!(
        step.stream(),
        Some(format!("pricing.recommendation-{name}"))
    );
    assert_eq!(proposal(step).recommendation, name);
}

/// A stream of these facts from its first version.
fn history(facts: &[(&str, Value)]) -> Stream {
    let mut held = Stream::default();
    for (version, (kind, data)) in (1..).zip(facts) {
        assert!(held.follow(version, kind, data), "{kind}");
    }
    held
}

fn offered() -> Proposal {
    proposed(json!({ "offer_price_amount": "7.00", "offer_price_currency_code": "USD" }))
}

fn payload(proposal: &Proposal) -> Value {
    let event = Stream::default().recommendation.propose(proposal, NOW);
    event.unwrap().unwrap().1
}

fn outcome(kind: &str) -> (String, Value) {
    let kind = format!("pricing.recommendation.{kind}");
    (
        kind,
        json!({ "recommendationId": offered().recommendation }),
    )
}

#[test]
fn a_proposal_carries_what_it_goes_by() {
    let padded = Proposal {
        listing: Some(" lst_1 ".into()),
        inventory_item: Some(" ".into()),
        currency: " usd".into(),
        market_price: 7.005,
        ..offered()
    };
    let event = Stream::default().recommendation.propose(&padded, NOW);
    let data = json!({
        "recommendationId": "rec_acc_1_active_listing_price_update_lst_1",
        "catalogItemId": "cat_1",
        "sellerAccountId": "acc_1",
        "actionType": "active-listing-price-update",
        "listingId": "lst_1",
        "inventoryItemId": null,
        "marketPriceAmount": 7.0,
        "marketCurrency": "USD",
        "marketSignalType": "offer",
        "currentPriceAmount": 10.0,
        "recommendedListAmount": 7.0,
        "reason": "Matched to the highest submitted buyer offer.",
        "quantityCap": 2,
        "observedAt": NOW,
    });
    assert_eq!(event, Ok(Some((PROPOSED, data))));
}

#[test]
fn a_proposal_is_refused_without_what_it_goes_by() {
    let good = offered();
    let spoils: [fn(&mut Proposal); 9] = [
        |p| p.list = f64::NAN,
        |p| p.market_price = 0.0,
        |p| p.recommendation = " ".into(),
        |p| p.catalog_item = String::new(),
        |p| p.seller = "\u{feff}".into(),
        |p| p.currency = "\n".into(),
        |p| p.current_price = Some(0.0),
        |p| p.quantity_cap = Some(0),
        |p| p.list = -1.0,
    ];
    for (at, spoil) in spoils.iter().enumerate() {
        let mut spoiled = good.clone();
        spoil(&mut spoiled);
        let refused = Stream::default().recommendation.propose(&spoiled, NOW);
        assert_eq!(refused, Err(Refused), "{at}");
    }
    assert!(Stream::default().recommendation.propose(&good, NOW).is_ok());
}

#[test]
fn one_dismissed_or_applied_is_proposed_again_at_another_price_only() {
    let first = (PROPOSED, payload(&offered()));
    let quiet = |facts: &[(&str, Value)], proposal: &Proposal| {
        let decided = history(facts).recommendation.propose(proposal, NOW);
        decided.unwrap().is_none()
    };
    for (kind, stays) in [("dismissed", true), ("applied", true), ("failed", false)] {
        let (kind, data) = outcome(kind);
        let facts = [first.clone(), (kind.as_str(), data)];
        assert_eq!(quiet(&facts, &offered()), stays, "{kind}");
        // What it is not compared by, and what it is.
        let other = Proposal {
            current_price: Some(11.0),
            quantity_cap: Some(9),
            ..offered()
        };
        assert_eq!(quiet(&facts, &other), stays, "{kind}");
        for changed in [
            Proposal {
                list: 6.99,
                ..offered()
            },
            Proposal {
                market_price: 7.01,
                ..offered()
            },
            Proposal {
                listing: None,
                ..offered()
            },
            Proposal {
                inventory_item: Some("inv_2".into()),
                ..offered()
            },
            Proposal {
                action: "draft-listing-price-update".into(),
                ..offered()
            },
        ] {
            assert!(!quiet(&facts, &changed), "{kind} {changed:?}");
        }
    }
    assert!(!quiet(std::slice::from_ref(&first), &offered()));
    // A price published over the one proposed is the one compared.
    let (dismissed, data) = outcome("dismissed");
    let published = json!({ "recommendedListAmount": 6.5 });
    let over = [
        first.clone(),
        ("pricing.recommendation.published", published),
        (dismissed.as_str(), data.clone()),
    ];
    assert!(!quiet(&over, &offered()));
    let half = Proposal {
        list: 6.5,
        ..offered()
    };
    assert!(quiet(&over, &half));
    // A member its proposal left out is not the null a command asks for.
    let mut without = payload(&Proposal {
        inventory_item: None,
        ..offered()
    });
    without.as_object_mut().unwrap().remove("inventoryItemId");
    let bare = Proposal {
        inventory_item: None,
        ..offered()
    };
    assert!(!quiet(
        &[(PROPOSED, without), (dismissed.as_str(), data)],
        &bare
    ));
}

#[test]
fn a_dismissal_needs_a_recommendation_and_is_made_once() {
    let first = (PROPOSED, payload(&offered()));
    let id = offered().recommendation;
    let data = json!({ "recommendationId": id, "dismissedAt": NOW });
    let event = ("pricing.recommendation.dismissed", data);
    let dismiss = |facts: &[(&str, Value)]| history(facts).recommendation.dismiss(NOW);
    assert_eq!(
        dismiss(std::slice::from_ref(&first)),
        Ok(Some(event.clone()))
    );
    for (kind, again) in [("failed", true), ("applied", true), ("dismissed", false)] {
        let (kind, data) = outcome(kind);
        let facts = [first.clone(), (kind.as_str(), data)];
        assert_eq!(dismiss(&facts), Ok(again.then(|| event.clone())), "{kind}");
    }
    assert_eq!(dismiss(&[]), Err(Refused));
    let unnamed = json!({ "recommendationId": "" });
    assert_eq!(dismiss(&[(PROPOSED, unnamed)]), Err(Refused));
}

#[test]
fn a_mark_is_left_once_on_a_recommendation_at_the_price_it_is_about() {
    let first = (PROPOSED, payload(&offered()));
    let mark = |kind: &'static str, data: Value| {
        let id = json!({ "recommendationId": offered().recommendation });
        (kind, with(id, data))
    };
    let applied = mark(
        "pricing.recommendation.applied",
        json!({ "appliedListingId": "lst_1", "appliedAt": NOW }),
    );
    let failed = mark(
        "pricing.recommendation.failed",
        json!({ "errorMessage": "Words.", "failedAt": NOW }),
    );
    let amount = history(std::slice::from_ref(&first))
        .recommendation
        .amount();
    let marks = |facts: &[(&str, Value)], listing: &str, words: &str, amount: Option<&str>| {
        let held = history(facts).recommendation;
        (
            held.applied(listing, amount, NOW),
            held.failed(words, amount, NOW),
        )
    };
    let proposed = std::slice::from_ref(&first);
    let both = (Ok(Some(applied.clone())), Ok(Some(failed.clone())));
    for amount in [amount.as_deref(), None] {
        assert_eq!(marks(proposed, " lst_1 ", "Words.\n", amount), both);
    }
    // One that recommends another price by now is left alone.
    let neither = (Ok(None), Ok(None));
    assert_eq!(marks(proposed, "lst_1", "Words.", Some("0.01")), neither);
    for (kind, applies, fails) in [
        ("failed", true, true),
        ("applied", false, false),
        ("dismissed", true, false),
    ] {
        let (kind, data) = outcome(kind);
        let facts = [first.clone(), (kind.as_str(), data)];
        let expected = (
            Ok(applies.then(|| applied.clone())),
            Ok(fails.then(|| failed.clone())),
        );
        assert_eq!(marks(&facts, "lst_1", "Words.", None), expected, "{kind}");
    }
    let refused = (Err(Refused), Err(Refused));
    assert_eq!(marks(&[], "lst_1", "Words.", None), refused);
    assert_eq!(marks(proposed, " ", "\u{feff}", None), refused);
}

#[test]
fn a_stream_is_read_from_its_start_or_from_a_proposal_without_a_gap() {
    let data = payload(&offered());
    let recorded = "pricing.market-price-snapshot.recorded";
    let from = |version, kind| Stream::default().follow(version, kind, &data);
    assert!(from(1, recorded) && from(1, PROPOSED) && from(7, PROPOSED));
    assert!(!from(2, recorded) && !from(0, PROPOSED));
    let mut held = Stream::default();
    assert!(held.follow(7, PROPOSED, &data) && held.follow(8, recorded, &data));
    assert!(!held.follow(8, recorded, &data) && !held.follow(10, PROPOSED, &data));
    assert_eq!(held.version, 8);
}

#[test]
fn a_refresh_cut_short_goes_on_behind_what_it_proposed() {
    let step = |listing: &str| {
        listed(json!({ "listing_id": listing, "offer_price_amount": "7.00",
            "offer_price_currency_code": "USD" }))
    };
    let steps = || {
        let mut steps: Vec<_> = ["own", "older", "dearer", "dismissed", "none", "failed"]
            .map(step)
            .into();
        steps.push(Step::Unpriced);
        steps.push(Step::Priced);
        steps
    };
    let at = |listing: &str, observed: &str| {
        let Step::Propose(proposal) = step(listing) else {
            panic!()
        };
        (
            PROPOSED,
            with(payload(&proposal), json!({ "observedAt": observed })),
        )
    };
    let name = |listing: &str| step(listing).stream().unwrap();
    let after = |listing: &str, kind: &str| {
        let (kind, data) = outcome(kind);
        let kind: &str = &kind;
        history(&[at(listing, NOW), (kind, data)])
    };
    let dearer = with(at("dearer", NOW).1, json!({ "marketPriceAmount": 8 }));
    let streams = HashMap::from([
        (name("own"), history(&[at("own", NOW)])),
        (
            name("older"),
            history(&[at("older", "2030-01-15T09:59:59.999Z")]),
        ),
        (name("dearer"), history(&[(PROPOSED, dearer)])),
        (name("dismissed"), after("dismissed", "dismissed")),
        (name("failed"), after("failed", "failed")),
    ]);
    let (rest, counts) = left(steps(), &streams, NOW, NOW_MS);
    assert_eq!(rest, ["older", "dearer", "none", "failed"].map(step));
    assert_eq!(counts.completed, 4);
    let result = json!({ "proposedCount": 2, "noRecommendationCount": 1 });
    assert_eq!(counts.result(), result);

    let mut whole = Counts::default();
    steps().iter().for_each(|step| whole.add(step));
    let result = json!({ "proposedCount": 6, "noRecommendationCount": 1 });
    assert_eq!((whole.completed, whole.result()), (8, result));
}

#[test]
fn a_price_without_its_currency_is_not_none() {
    let step = Candidate {
        offer: Money {
            amount: None,
            currency: Some("USD".into()),
        },
        ..Candidate::default()
    };
    assert_eq!(step.step(), Step::Unpriced);
    assert_eq!(stream("rec_1"), "pricing.recommendation-rec_1");
}

const PRICED: &str = "active-listing-price-update";
const REPRICED: &str = "draft-listing-price-update";

fn chosen(recommendation: &str, action: &str) -> Chosen {
    Chosen {
        place: 0,
        recommendation: recommendation.into(),
        action: action.into(),
        listing: Some("lst_1".into()),
        priced: true,
        settled: false,
    }
}

/// One the job names at this place, for the price of `lst_1`.
fn at(place: usize, recommendation: &str) -> Chosen {
    Chosen {
        place,
        ..chosen(recommendation, PRICED)
    }
}

/// A recommendation of 9.90 over 12.00, or as these changes say, made at this
/// position among all facts.
fn suggested(position: i64, changes: Value) -> Stream {
    let own = json!({ "recommendedListAmount": 9.9, "currentPriceAmount": 12,
        "marketCurrency": "USD", "inventoryItemId": "inv_1", "quantityCap": 2 });
    let data = with(with(payload(&offered()), own), changes);
    let mut held = history(&[(PROPOSED, data)]);
    held.note(PROPOSED, position, 0);
    held
}

/// What became of one at this time, in milliseconds.
fn then(mut held: Stream, kind: &str, at: i64) -> Stream {
    let (kind, data) = outcome(kind);
    assert!(held.follow(held.version + 1, &kind, &data));
    held.note(&kind, 100, at);
    held
}

/// Asked at 1000 and begun at 2000, by a seller who saw 9.90 over 12.00.
fn request() -> Request {
    let approved = json!({ "recommendationId": "rec_1", "priceAmount": "9.90",
        "priceCurrencyCode": "USD", "currentPriceAmount": "12.00" });
    Request {
        approved: HashMap::from([("rec_1".into(), approved)]),
        started: 2000,
        created: 1000,
        attempt: 1,
    }
}

/// The step for one alone.
fn only(row: Chosen, held: Stream, request: &Request) -> apply::Step {
    let streams = HashMap::from([(stream(&row.recommendation), Some(held))]);
    let (steps, settled) = plan(&[row], &streams, request, &Told::default());
    assert_eq!((steps.len(), settled), (1, Settled::default()));
    steps.into_iter().next().unwrap()
}

fn refused(words: &str) -> End {
    assert!(RUNTIME_TS.contains(&format!("\"{words}\"")), "{words}");
    End::Refused(words.into())
}

fn command(step: apply::Step) -> Command {
    step.ask.unwrap().command
}

#[test]
fn a_chosen_recommendation_prices_its_listing_or_lists_its_item() {
    for action in [PRICED, REPRICED] {
        let price = Command::Price(Price {
            listing: "lst_1".into(),
            amount: "9.90".into(),
            currency: "USD".into(),
        });
        let step = only(chosen("rec_1", action), suggested(1, json!({})), &request());
        assert_eq!(step.amount.as_deref(), Some("9.90"));
        assert_eq!(command(step), price);
    }
    // Another after each that was applied.
    let once = then(suggested(1, json!({})), "applied", 10);
    let twice = then(once.clone(), "applied", 20);
    let again = |mut held: Stream| {
        let data = payload(&offered());
        let given = json!({ "recommendedListAmount": 9.9, "quantityCap": 2 });
        assert!(held.follow(held.version + 1, PROPOSED, &with(data, given)));
        held
    };
    for (recommendation, held, listing) in [
        ("rec_1", suggested(1, json!({})), "lst_pricing_rec_1"),
        (
            "rec--1.\u{e9} a",
            suggested(1, json!({})),
            "lst_pricing_rec_1_a",
        ),
        ("a-_-b", suggested(1, json!({})), "lst_pricing_a___b"),
        ("-", suggested(1, json!({})), "lst_pricing__"),
        ("rec_1", again(once), "lst_pricing_rec_1_2"),
        ("rec_1", again(twice), "lst_pricing_rec_1_3"),
    ] {
        let creation = Command::Create(Creation {
            listing: listing.into(),
            item: "inv_1".into(),
            amount: "9.90".into(),
            currency: "USD".into(),
            cap: 2,
        });
        let step = only(chosen(recommendation, CREATE), held, &request());
        assert_eq!(command(step), creation);
    }
}

#[test]
fn a_chosen_recommendation_fails_in_the_incumbent_s_order_and_words() {
    let bare = json!({ "recommendedListAmount": null, "inventoryItemId": "", "quantityCap": 0 });
    let priced = json!({ "inventoryItemId": "", "quantityCap": 0 });
    let itemless = json!({ "inventoryItemId": null });
    let capless = json!({ "quantityCap": 0 });
    let ends = |row: &Chosen, changes: &Value| {
        let step = only(row.clone(), suggested(1, changes.clone()), &request());
        step.ask.map(|_| ())
    };
    let unpriced = refused("Recommendation is missing a recommended price.");
    for action in [PRICED, REPRICED] {
        let nowhere = Chosen {
            listing: Some(String::new()),
            priced: false,
            ..chosen("rec_1", action)
        };
        let unvalued = Chosen {
            priced: false,
            ..chosen("rec_1", action)
        };
        let listed = chosen("rec_1", action);
        let money = json!({ "marketCurrency": null });
        for (row, changes, end) in [
            (&nowhere, &bare, unpriced.clone()),
            (&nowhere, &money, unpriced.clone()),
            (
                &nowhere,
                &priced,
                refused("Recommendation is missing a listing target."),
            ),
            (
                &unvalued,
                &priced,
                refused("Listing price is incomplete. A seller-authored currency is required."),
            ),
        ] {
            assert_eq!(ends(row, changes), Err(end), "{action}");
        }
        assert_eq!(ends(&listed, &priced), Ok(()), "{action}");
    }
    let draft = Chosen {
        listing: None,
        priced: false,
        ..chosen("rec_1", CREATE)
    };
    let no_item = refused("Recommendation is missing an inventory target.");
    for (changes, end) in [
        (&bare, unpriced),
        (&priced, no_item.clone()),
        (&itemless, no_item),
        (
            &capless,
            refused("Recommendation is missing a draft quantity cap."),
        ),
    ] {
        assert_eq!(ends(&draft, changes), Err(end));
    }
    assert_eq!(ends(&draft, &json!({})), Ok(()));
}

/// The key is what the incumbent's own helper gives.
#[test]
fn a_command_is_known_by_its_request_and_its_price() {
    let step = |changes| only(chosen("rec_1", PRICED), suggested(1, changes), &request());
    let own = command(step(json!({})));
    let key = |command: &Command, job| command.key("acc_1", job, "rec_1").as_str().to_owned();
    assert_eq!(
        key(&own, "job_1"),
        "pricing_rec_18a6cbe21397d5a27354721d32c42c993075a0eb2ea4e100"
    );
    let dearer = command(step(json!({ "recommendedListAmount": 9.91 })));
    let keys = [
        key(&own, "job_1"),
        key(&own, "job_2"),
        key(&dearer, "job_1"),
    ];
    assert_eq!(keys.iter().collect::<HashSet<_>>().len(), 3);
}

#[test]
fn a_price_is_put_only_over_the_one_its_seller_agreed_to_replace() {
    let listed = |amount: Option<&str>, currency: &str| Listed {
        version: 3,
        amount: amount.map(Into::into),
        currency: Some(currency.into()),
        cap: 2,
        withdrawn: false,
    };
    let own = listed(Some("12"), "USD");
    let step = |changes, request: &Request| {
        let step = only(chosen("rec_1", PRICED), suggested(1, changes), request);
        step.ask.unwrap()
    };
    let ask = step(json!({}), &request());
    assert_eq!(ask.judge(Some(&own)), None);
    assert_eq!(ask.judge(None), Some(refused("Listing not found.")));
    let moved = refused(
        "The listing's price has changed since this was recommended. \
         Choose Refresh to update the suggestions, then choose again.",
    );
    for other in [
        listed(Some("12.01"), "USD"),
        listed(Some("12.00"), "EUR"),
        listed(Some("9.90"), "EUR"),
        listed(None, "USD"),
    ] {
        assert_eq!(ask.judge(Some(&other)), Some(moved.clone()), "{other:?}");
    }
    // It has the price already, however that came to be.
    let done = Listed {
        withdrawn: true,
        ..listed(Some("9.9"), "USD")
    };
    assert_eq!(ask.judge(Some(&done)), Some(End::Applied));
    // Recommended against another price than the one the seller saw.
    let against = step(json!({ "currentPriceAmount": 11 }), &request());
    assert_eq!(against.judge(Some(&own)), Some(moved.clone()));

    let approved = |changes: Value| {
        let mut request = request();
        let shown = request.approved.remove("rec_1").unwrap();
        request
            .approved
            .insert("rec_1".into(), with(shown, changes));
        step(json!({}), &request)
    };
    let changed = refused("The suggested price has changed. Check it, then apply it again.");
    for (changes, end) in [
        (json!({ "priceAmount": "9.900" }), None),
        (json!({ "priceAmount": "9.89" }), Some(changed.clone())),
        (json!({ "priceCurrencyCode": "EUR" }), Some(changed.clone())),
        (
            json!({ "currentPriceAmount": "11.00" }),
            Some(moved.clone()),
        ),
        (json!({ "currentPriceAmount": null }), Some(moved)),
    ] {
        assert_eq!(
            approved(changes.clone()).judge(Some(&own)),
            end,
            "{changes}"
        );
    }
    let unasked = step(json!({}), &Request::default());
    let shown = refused("Check the suggested price, then apply it again.");
    assert_eq!(unasked.judge(Some(&own)), Some(shown.clone()));
    // What stands is said without an approval.
    assert_eq!(unasked.judge(Some(&done)), Some(End::Applied));
    assert_eq!(unasked.judge(None), Some(refused("Listing not found.")));

    let draft = |request: &Request| {
        let step = only(chosen("rec_1", CREATE), suggested(1, json!({})), request);
        step.ask.unwrap()
    };
    let ask = draft(&request());
    assert_eq!(ask.judge(None), None);
    assert_eq!(draft(&Request::default()).judge(None), Some(shown));
    let made = listed(Some("9.90"), "USD");
    for ask in [ask, draft(&Request::default())] {
        assert_eq!(ask.judge(Some(&made)), Some(End::Applied));
        let different = refused(
            "This item already has a listing with a different price or quantity. \
             Change that listing instead.",
        );
        let capped = Listed {
            cap: 3,
            ..made.clone()
        };
        assert_eq!(ask.judge(Some(&capped)), Some(different.clone()));
        assert_eq!(ask.judge(Some(&own)), Some(different));
        let gone = Listed {
            withdrawn: true,
            ..made.clone()
        };
        let withdrawn = refused(
            "The listing made from this recommendation was withdrawn. \
             To sell this item, create a new listing.",
        );
        assert_eq!(ask.judge(Some(&gone)), Some(withdrawn));
    }
}

#[test]
fn a_recommendation_becomes_what_marketplace_decides() {
    let asked = |action, changes| {
        let step = only(chosen("rec_1", action), suggested(1, changes), &request());
        step.ask.unwrap()
    };
    let price = asked(PRICED, json!({}));
    let decided = |seen, decision| price.end(Sent::Decided { seen, decision });
    let done = |version, no_op| Decision::Succeeded { version, no_op };
    assert_eq!(price.end(Sent::Judged(End::Handled)), End::Handled);
    assert_eq!(decided(3, done(4, false)), End::Applied);
    assert_eq!(decided(4, done(4, true)), End::Applied);
    // An earlier send did it, and the listing changed again since.
    let moved = refused(
        "The listing's price has changed since this was recommended. \
         Choose Refresh to update the suggestions, then choose again.",
    );
    assert_eq!(decided(6, done(4, false)), moved);
    let words = Decision::Refused("Words.".into());
    assert_eq!(decided(3, words), End::Refused("Words.".into()));
    let conflict = Decision::Conflict("Words.".into());
    assert_eq!(decided(3, conflict), End::Unconfirmed);
    assert_eq!(decided(0, Decision::Unknown), End::Unconfirmed);
    // A draft is compared with what was recommended, to the letter.
    let different = refused(
        "This item already has a listing with a different price or quantity. \
         Change that listing instead.",
    );
    for (currency, end) in [("USD", End::Applied), (" usd ", different)] {
        let draft = asked(CREATE, json!({ "marketCurrency": currency }));
        let sent = Sent::Decided {
            seen: 0,
            decision: done(1, false),
        };
        assert_eq!(draft.end(sent), end, "{currency}");
    }
}

#[test]
fn a_mark_says_what_became_of_the_recommendation_it_finds() {
    let own = || suggested(1, json!({}));
    let step = only(chosen("rec_1", PRICED), own(), &request());
    let mark = |held: Stream, end: &End| {
        let (end, marked) = step.mark(&held.recommendation, end, NOW).unwrap();
        let said = marked.map(|(kind, data)| {
            let words = data["errorMessage"].as_str().unwrap_or_default();
            (kind.rsplit('.').next().unwrap(), words.to_owned())
        });
        (end, said)
    };
    let dearer = || suggested(2, json!({ "recommendedListAmount": 9.91 }));
    let applied = Some(("applied", String::new()));
    assert_eq!(mark(own(), &End::Applied), (End::Applied, applied));
    assert_eq!(mark(dearer(), &End::Applied), (End::Applied, None));

    let end = End::Refused("Words.".into());
    let failed = |words: &str| Some(("failed", words.to_owned()));
    assert_eq!(mark(own(), &end), (end.clone(), failed("Words.")));
    // The words are not about the price it recommends now.
    let words = "The suggested price has changed. Check it, then apply it again.";
    assert_eq!(mark(dearer(), &end), (refused(words), failed(words)));
    let gave_up = then(dearer(), "failed", 1);
    assert_eq!(mark(gave_up, &end), (end.clone(), None));
    for kind in ["applied", "dismissed"] {
        assert_eq!(mark(then(own(), kind, 1), &end), (End::Handled, None));
    }
    assert_eq!(mark(own(), &End::Unconfirmed), (End::Unconfirmed, None));
    let none = Stream::default().recommendation;
    assert_eq!(step.mark(&none, &end, NOW), Err(Refused));
}

#[test]
fn a_job_remembers_what_became_of_each_and_says_it_in_the_end() {
    let mut told = Told::default();
    for (place, end) in [
        (4, End::Applied),
        (0, End::Refused("Words.".into())),
        (2, End::Unconfirmed),
        (1, End::Handled),
    ] {
        told.add(place, end);
    }
    let progress = told.save(json!({ "phase": "processing", "completed": 4, "total": 9 }));
    let saved = json!([[4, "applied"], [0, { "refused": "Words." }], [2, "unconfirmed"],
        [1, "handled"]]);
    let whole = json!({ "phase": "processing", "completed": 4, "total": 9, "told": saved });
    assert_eq!((told.completed(), &progress), (4, &whole));
    assert_eq!(Told::saved(&progress), told);
    // One that does not say all of it is started over.
    for progress in [
        json!({ "completed": 3 }),
        json!({ "told": [4, 0] }),
        json!({ "told": [[4, "applied"], [0, "gone"]] }),
    ] {
        assert_eq!(Told::saved(&progress), Told::default());
    }

    let asked = ["rec_0", "rec_1", "rec_2", "rec_3", "rec_4"];
    let settled = Settled {
        applied: 1,
        handled: 2,
    };
    let all = Outcome::of(settled, &told, &asked);
    let result = json!({ "appliedCount": 2, "failedCount": 1, "alreadyHandledCount": 3,
        "unconfirmedRecommendationIds": ["rec_2"] });
    assert_eq!(all.result(), result);
    let why = json!([{ "recommendationId": "rec_0", "reason": "Words." }]);
    let why = json!({ "refusedRecommendations": why });
    assert_eq!(all.whole(), with(result, why));
    let bare = Told::default();
    let none = Outcome::of(Settled::default(), &bare, &asked);
    let nothing = json!({ "appliedCount": 0, "failedCount": 0 });
    assert_eq!((none.result(), none.whole()), (nothing.clone(), nothing));
}

/// The sentences are what the incumbent's own functions give.
#[test]
fn a_job_ends_with_the_incumbent_s_sentences() {
    let message = |applied, refused, handled, unconfirmed| {
        let mut told = Told::default();
        for (count, end) in [
            (refused, End::Refused("Words.".into())),
            (unconfirmed, End::Unconfirmed),
        ] {
            (0..count).for_each(|place| told.add(place, end.clone()));
        }
        Outcome::of(Settled { applied, handled }, &told, &[]).message()
    };
    for (counts, words) in [
        ((0, 0, 0, 0), "Nothing to apply."),
        (
            (0, 0, 1, 0),
            "Nothing to apply. 1 was already applied or dismissed.",
        ),
        (
            (1, 1, 0, 1),
            "1 recommendation applied. 1 wasn't applied. The reason is next to it. \
             1 couldn't be confirmed. Check its price, then try again.",
        ),
        (
            (2, 3, 4, 5),
            "2 recommendations applied. 3 weren't applied. The reason is next to each one. \
             4 were already applied or dismissed. \
             5 couldn't be confirmed. Check their prices, then try again.",
        ),
        (
            (0, 0, 0, 1),
            "1 couldn't be confirmed. Check its price, then try again.",
        ),
    ] {
        let (applied, refused, handled, unconfirmed) = counts;
        assert_eq!(message(applied, refused, handled, unconfirmed), words);
    }
    for (counts, words) in [
        ((0, 0, 0), "Nothing to dismiss."),
        (
            (0, 0, 2),
            "Nothing to dismiss. 2 were already applied or dismissed.",
        ),
        (
            (1, 1, 1),
            "1 recommendation dismissed. 1 couldn't be dismissed. Try again. \
             1 was already applied or dismissed.",
        ),
        ((3, 0, 0), "3 recommendations dismissed."),
    ] {
        assert_eq!(dismissed_message(counts.0, counts.1, counts.2), words);
    }
}

#[test]
fn an_apply_goes_on_with_what_is_open_and_counts_the_rest() {
    let ids = [
        "told", "applied", "earlier", "asked", "gone", "failed", "open", "none", "lost",
    ];
    let mut rows: Vec<_> = (0..)
        .zip(ids)
        .map(|(place, id)| Chosen {
            listing: Some(format!("lst_{id}")),
            ..at(place, id)
        })
        .collect();
    // The feed says so, whatever its stream did since.
    rows.push(Chosen {
        settled: true,
        listing: Some("lst_feed".into()),
        ..at(9, "feed")
    });
    let own = || suggested(1, json!({}));
    // Applied before it was asked, and proposed again.
    let mut again = then(own(), "applied", 999);
    let data = payload(&offered());
    assert!(again.follow(again.version + 1, PROPOSED, &data));
    let streams = HashMap::from([
        (stream("told"), Some(own())),
        (stream("applied"), Some(then(own(), "applied", 2000))),
        (stream("earlier"), Some(again)),
        (stream("asked"), Some(then(own(), "applied", 1999))),
        (stream("gone"), Some(then(own(), "dismissed", 1))),
        (stream("failed"), Some(then(own(), "failed", 1))),
        (stream("open"), Some(own())),
        (stream("lost"), None),
        (stream("feed"), Some(own())),
    ]);
    let mut told = Told::default();
    told.add(0, End::Unconfirmed);
    let left = |attempt: i32| {
        let request = Request {
            attempt,
            ..request()
        };
        let (steps, settled) = plan(&rows, &streams, &request, &told);
        let counts = Settled {
            applied: 1,
            handled: 3,
        };
        assert_eq!(settled, counts);
        steps
    };
    let names = |attempt| -> Vec<_> {
        let steps = left(attempt).into_iter();
        steps.map(|step| step.recommendation).collect()
    };
    assert_eq!(names(1), ["earlier", "failed", "open", "none", "lost"]);
    // Each attempt begins with another one.
    assert_eq!(names(2), ["failed", "open", "none", "lost", "earlier"]);
    assert_eq!(names(5), ["lost", "earlier", "failed", "open", "none"]);
    assert_eq!(names(6), names(1));
    let ends: Vec<_> = left(1).into_iter().map(|step| step.ask.err()).collect();
    let unpriced = refused("Recommendation is missing a recommended price.");
    let expected = [None, None, None, Some(unpriced), Some(End::Unconfirmed)];
    assert_eq!(ends, expected);
    let nothing = plan(&[], &streams, &request(), &told);
    assert_eq!(nothing, (Vec::new(), Settled::default()));
}

#[test]
fn of_several_for_one_listing_only_the_one_suggested_last_is_its_price() {
    let left = |rows: &[Chosen], streams: &[(&str, Option<Stream>)], told: &Told| -> Vec<_> {
        let streams = streams.iter().cloned();
        let streams = streams.map(|(id, held)| (stream(id), held)).collect();
        let (steps, _) = plan(rows, &streams, &request(), told);
        steps
            .into_iter()
            .map(|step| (step.recommendation, step.ask.err()))
            .collect()
    };
    let newer = "Another recommendation for this listing is newer, so this one was not used.";
    let ok = |id: &str| (id.to_owned(), None);
    let fails = |id: &str| (id.to_owned(), Some(refused(newer)));
    let one = |id: &'static str, position| (id, Some(suggested(position, json!({}))));
    let pair = [at(0, "older"), at(1, "newer")];
    let turned = [at(1, "newer"), at(0, "older")];
    let none = Told::default();

    // In whichever order the feed has them. Of two at once the first one is it.
    let open = [one("older", 5), one("newer", 9)];
    assert_eq!(left(&pair, &open, &none), [fails("older"), ok("newer")]);
    assert_eq!(left(&turned, &open, &none), [ok("newer"), fails("older")]);
    let even = [one("older", 5), one("newer", 5)];
    assert_eq!(left(&pair, &even, &none), [ok("older"), fails("newer")]);
    // Whatever became of the newer one, or if it was told already.
    for kind in ["applied", "dismissed"] {
        let gone = then(suggested(9, json!({})), kind, 1);
        let streams = [one("older", 5), ("newer", Some(gone))];
        assert_eq!(left(&pair, &streams, &none), [fails("older")], "{kind}");
    }
    let mut told = Told::default();
    told.add(1, End::Applied);
    assert_eq!(left(&pair, &open, &told), [fails("older")]);
    // One that cannot be read may be the newest.
    let lost = |id: &str| (id.to_owned(), Some(End::Unconfirmed));
    let streams = [one("older", 5), ("newer", None)];
    assert_eq!(left(&pair, &streams, &none), [lost("older"), lost("newer")]);
    assert_eq!(
        left(&turned, &streams, &none),
        [lost("newer"), lost("older")]
    );

    // Others are for another listing, or list an item.
    let elsewhere = Chosen {
        listing: Some("lst_2".into()),
        ..at(1, "newer")
    };
    let draft = Chosen {
        action: CREATE.into(),
        ..at(2, "draft")
    };
    let rows = [at(0, "older"), elsewhere, draft];
    let streams = [one("older", 5), one("newer", 9), one("draft", 11)];
    let all = [ok("older"), ok("newer"), ok("draft")];
    assert_eq!(left(&rows, &streams, &none), all);
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_statements_are_the_incumbent_text() {
    use super::postgres::{LISTED, UNLISTED};
    let source = RUNTIME_TS.replace('\r', "");
    for (sql, order) in [
        (LISTED, "\n     ORDER BY listing.listing_id"),
        (UNLISTED, "\n     ORDER BY item.item_id"),
    ] {
        let sql = sql.strip_suffix(order).unwrap();
        assert_eq!(source.matches(&format!("`{sql}`,\n")).count(), 1, "{sql}");
    }
}

/// The incumbent's text this port was written from. A change there changes what
/// the lane writes, so port it before moving its pin.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            DOMAIN_TS,
            "export const initialPricingRecommendationState",
            "\n};\n",
            0x919f_2860_dd72_f184,
        ),
        (
            DOMAIN_TS,
            "function normalizeActionType(",
            "    case \"PublishRecommendation\":",
            0x319b_5ebc_9cc6_c472,
        ),
        (
            DOMAIN_TS,
            "    case \"ProposeRecommendation\": {",
            "    case \"MarkRecommendationApplied\":",
            0x6329_771a_6090_0898,
        ),
        (
            DOMAIN_TS,
            "    case \"MarkRecommendationApplied\":",
            "    case \"DismissRecommendation\":",
            0xefa9_beee_7655_bcca,
        ),
        (
            DOMAIN_TS,
            "    case \"DismissRecommendation\":",
            "\n    default:",
            0xff8e_b274_e97e_7dac,
        ),
        (
            DOMAIN_TS,
            "export const evolvePricingRecommendation",
            "\n};\n",
            0xd8b8_87ac_9640_5d40,
        ),
        (
            RUNTIME_TS,
            "function moneyNumber(",
            "\nexport type PricingRecommendationServices",
            0xfb71_a020_6a30_f4d7,
        ),
        (
            RUNTIME_TS,
            "const RECORD_DECISION_ATTEMPTS",
            "\ntype PricingRecommendationWorkUnitPayload",
            0x2f84_8ddc_ba22_b623,
        ),
        (
            RUNTIME_TS,
            "  const readRecommendation =",
            "\n  };\n",
            0xd306_807a_a2f9_9740,
        ),
        (
            RUNTIME_TS,
            "export function appliedRecommendationsMessage(",
            "\n/** One draft per applied suggestion",
            0xd154_691b_2fe8_4b10,
        ),
        (
            RUNTIME_TS,
            "  const refreshRecommendations:",
            "\n  };\n",
            0xe57c_de8f_b125_b114,
        ),
        (
            RUNTIME_TS,
            "  const applyRecommendations:",
            "\n  };\n",
            0x28df_4479_8822_3a7a,
        ),
        (
            RUNTIME_TS,
            "  const dismissRecommendations:",
            "\n  };\n",
            0x23f0_4ff2_4d34_d1d5,
        ),
        (
            RUNTIME_TS,
            "    enqueueRecommendationJob: async",
            "\n    },\n",
            0x66cd_6013_001b_06b9,
        ),
        (
            RUNTIME_TS,
            "    processNextRecommendationJob: async",
            "\n    },\n",
            0x62eb_5762_1bab_2e1d,
        ),
        (
            RUNTIME_TS,
            "  async function processNextDismissWorkUnit(",
            "\nfunction pricingRecommendationCommandSnapshot(",
            0x490a_ca83_8cc8_b794,
        ),
        (
            RUNTIME_TS,
            "function listingIdForPricingRecommendation(",
            "\nfunction createPricingRecommendationJobId(",
            0xef1a_8811_66d2_4b39,
        ),
        (
            QUERIES_TS,
            "export async function listAccountRecommendationsByIds(",
            "\n}\n",
            0x4180_6c2e_71d5_ed1b,
        ),
        (
            SCHEMA_TS,
            "CREATE OR REPLACE VIEW pricing_recommendation_feed",
            ";\n",
            0x610c_bc42_b02c_bbd4,
        ),
        (
            ESTIMATE_TS,
            "export function isMarketEstimateCurrentAt(",
            "\n}\n",
            0xee2d_72f9_d903_5e7e,
        ),
        (
            JOBS_TS,
            "          workflowName: \"pricing.recommendation-jobs\",",
            "    ...(processNextEvaluationJob ",
            0x4e2b_2460_86b2_6da2,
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

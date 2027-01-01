use super::*;
use crate::attempt::Attempt;

use crate::create::Supply;
use crate::price::{self, UPDATED};
use chase_sets_marketplace_inventory_draft_consumer_runner::draft::Described;
use chase_sets_marketplace_inventory_supply_runner::policy;
use chase_sets_marketplace_listing_stock_runner::terms::{Account, Policy, Terms};
use chase_sets_projection_runner::{Fact, Stamped};
use serde_json::{Value, json};

mod batch;
mod engine;
mod stock;

const AT: &str = "2026-12-24T08:00:00.000Z";
const SELLER: &str = "acc_seller";

fn key() -> Key {
    Key::of("pricing_rec", &["pricing-recommendation", SELLER, "rec_1"])
}

fn costs(amount: &str) -> Price {
    Price {
        listing: "lst_1".into(),
        amount: amount.into(),
        currency: "USD".into(),
    }
}

fn priced(amount: &str) -> Attempt {
    Attempt::price(SELLER, &key(), &costs(amount)).unwrap()
}

/// The events of `lst_1`, each at the next version.
fn history(events: &[(&str, Value)]) -> Vec<Fact> {
    let event = |(at, (kind, payload)): (usize, &(&str, Value))| Fact {
        id: format!("evt_{at}"),
        stream: "marketplace.listing-lst_1".into(),
        version: at as i64 + 1,
        position: at as i64 + 1,
        kind: format!("marketplace.listing.{kind}"),
        payload: payload.clone(),
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    };
    events.iter().enumerate().map(event).collect()
}

/// A personal seller under a schedule of 10% and a dollar.
fn terms(schedule: &str) -> Terms {
    let seller = Account {
        kind: Some("personal".into()),
        status: Some("active".into()),
        founders: (None, None),
    };
    let schedule = Policy {
        id: schedule.into(),
        bps: Some(1_000),
        fixed: Some("1.00".into()),
        ..Policy::default()
    };
    Terms {
        account: Some(seller),
        schedules: vec![schedule],
        ..Terms::default()
    }
}

/// Units locked at those terms for `price`.
fn lock(units: i64, price: &str, schedule: &str) -> Value {
    let terms = terms(schedule);
    let seller = terms.account.as_ref().unwrap();
    terms.tranche(units, price, seller, AT).unwrap()
}

fn created(changed: &[(&str, Value)]) -> (&'static str, Value) {
    let mut data = json!({
        "listingId": "lst_1", "accountId": SELLER, "inventoryItemId": "inv_1", "catalogItemId": "cat_1",
        "productId": "cat_1::", "selectedOptions": [], "priceAmount": "10.00", "priceCurrencyCode": "USD",
        "productMeasureSnapshot": { "measureVersion": "pm_1" }, "gradedCard": null, "quantityCap": 3,
        "evidence": [], "feeLocks": [lock(2, "10.00", "sch_1"), lock(1, "10.00", "sch_2")],
    });
    for (name, value) in changed {
        data[*name] = value.clone();
    }
    ("created", data)
}

/// A channel-only listing's creation, which is read only as its whole record.
fn channel_only() -> (&'static str, Value) {
    let (kind, mut data) = created(&[
        ("schemaVersion", json!(2)),
        ("publicationScope", json!("channel-only")),
        ("nativeVisibility", json!("disabled")),
        ("nativeFeeState", json!("not-enrolled")),
        ("shippingAllowancePercentageBps", json!(0)),
        ("purchaseLimits", create::limits()),
        ("feeLocks", json!([])),
    ]);
    for name in [
        "itemLanguageCode",
        "itemTitle",
        "itemSubtitle",
        "productSummary",
        "storageLocationName",
        "shipFromCode",
        "shipFromAddress",
        "marketplaceSalesFeeUnitAmount",
        "sellerNetUnitAmount",
        "termsScheduleId",
        "termsAgreementId",
        "termsResolvedAt",
        "feeQuoteFingerprint",
        "evidenceRequirements",
    ] {
        data[name] = Value::Null;
    }
    (kind, data)
}

#[test]
fn a_key_is_the_hash_of_what_it_names() {
    let expected = "pricing_rec_ad4a1e5fde7729e8c4ceaa602a584d8b2c4d70ca5640975e";
    assert_eq!(key().as_str(), expected);
}

/// The hashes are those of the incumbent's formula.
#[test]
fn an_attempt_is_bound_to_its_listing_and_its_request() {
    let attempt = priced("12.50");
    let fingerprint = "0023895672c7f5421a056403b3a2dbe9e0feea70e4b196281e35c96c59aca275";
    assert_eq!(attempt.prefix(), format!("mla_{fingerprint}"));
    assert_eq!(
        attempt.metadata(),
        json!({ "marketplaceAttempt": {
            "schemaVersion": 1, "mutationKind": "listing.update-price", "attemptKeyFingerprint": fingerprint,
            "requestHash": "00a96ba293caf6dfe34293f872cfa3ceb522d5982cbd0b43b0120ff269ba4537",
        }})
    );
    let request = |amount| priced(amount).request;
    for (one, same) in [
        ("10.00", "10"),
        ("10.00", " 010\u{a0}"),
        ("0.50", "\u{feff}000.5 "),
        ("0", "00.00"),
    ] {
        assert_eq!(request(one), request(same));
    }
    for (one, other) in [("10.00", "1"), ("10", "10."), ("0.5", ".5"), ("1", "1e0")] {
        assert_ne!(request(one), request(other));
    }
    for unnamed in ["", "lst 1", "lst/1", "lst_é", &"x".repeat(1_025)] {
        let price = Price {
            listing: unnamed.into(),
            ..costs("1.00")
        };
        assert!(Attempt::price(SELLER, &key(), &price).is_none());
    }
}

#[test]
fn a_receipt_is_what_the_attempts_own_events_say() {
    let attempt = priced("12.50");
    let mut events = history(&[
        created(&[]),
        ("price-updated", json!({})),
        ("published", json!({})),
    ]);
    let stamped = |kind: &str| Stamped {
        kind: kind.into(),
        account: SELLER.into(),
        metadata: attempt.metadata(),
    };
    assert_eq!(attempt.receipt(&events, &[]), None);
    events[1].id = format!("{}:0", attempt.prefix());
    let receipt = |of: &Attempt, stamped: Stamped| of.receipt(&events, &[stamped]).unwrap();
    let done = Decision::Succeeded {
        version: 2,
        no_op: false,
    };
    assert_eq!(receipt(&attempt, stamped(UPDATED)), done);
    let unended = receipt(&attempt, stamped("marketplace.listing.published"));
    assert_eq!(unended, Decision::Unknown);
    let other = Stamped {
        account: "acc_other".into(),
        ..stamped(UPDATED)
    };
    let bare = Stamped {
        metadata: json!({}),
        ..stamped(UPDATED)
    };
    for conflict in [
        receipt(&priced("12.51"), stamped(UPDATED)),
        receipt(&attempt, other),
        receipt(&attempt, bare),
    ] {
        assert!(matches!(conflict, Decision::Conflict(_)), "{conflict:?}");
    }
}

#[test]
fn a_caller_names_a_command_plainly() {
    for name in ["0123456789abcdefghij_-", &"Z".repeat(128)] {
        assert_eq!(Key::given(name).unwrap().as_str(), name);
    }
    for name in [
        "",
        "0123456789abcdefghijk",
        "0123456789abcdefghij:k",
        &"Z".repeat(129),
    ] {
        assert_eq!(Key::given(name), None, "{name}");
    }
}

/// The hashes are those of the incumbent's formula.
#[test]
fn a_command_for_an_account_ends_in_any_of_its_events() {
    let key = Key::given("0123456789abcdefghijkl").unwrap();
    let of = |mutation, account| {
        let request = json!({ "maxOpenOrders": 7 });
        Attempt::seller(mutation, account, &key, &request)
    };
    let attempt = of(&attempt::ORDER_CAPACITY, SELLER).unwrap();
    let fingerprint = "9884fcceca26cc8f1d4baa5f92ca62b95b13b437034deb8e2c75f7ae0a717452";
    let request = "2c2157e0ded6f30e7e929a44c663981f9fdff2063747f9f479c48b23fe119418";
    assert_eq!(attempt.prefix(), format!("mla_{fingerprint}"));
    assert!(attempt.asks(request) && !attempt.asks(fingerprint));
    assert!(of(&attempt::ORDER_CAPACITY, "acc 1").is_none());
    for (mutation, kind, ends) in [
        (&attempt::ORDER_CAPACITY, "order-capacity.cleared", true),
        (
            &attempt::ORDER_CAPACITY,
            "listing-availability.enabled",
            false,
        ),
        (
            &attempt::AVAILABILITY,
            "listing-availability.offers-disabled",
            true,
        ),
        (
            &attempt::AWAY,
            "listing-availability.away-window-cancelled",
            true,
        ),
        (&attempt::AWAY, "listing-availability.disabled", false),
    ] {
        let attempt = of(mutation, SELLER).unwrap();
        let mut events = history(&[("", json!({}))]);
        events[0].id = format!("{}:0", attempt.prefix());
        let stamped = Stamped {
            kind: format!("marketplace.seller-{kind}"),
            account: SELLER.into(),
            metadata: attempt.metadata(),
        };
        let done = matches!(
            attempt.receipt(&events, &[stamped]),
            Some(Decision::Succeeded { version: 1, .. })
        );
        assert_eq!(done, ends, "{kind}");
    }
}

#[test]
fn a_price_keeps_the_terms_each_unit_was_listed_at() {
    let events = history(&[created(&[])]);
    let payload = price::decide(&events, SELLER, &costs("20.00"), Ok(()));
    let (first, last) = (lock(2, "20.00", "sch_1"), lock(1, "20.00", "sch_2"));
    assert_eq!(
        payload.unwrap().unwrap(),
        json!({
            "priceAmount": "20.00", "priceCurrencyCode": "USD", "marketplaceSalesFeeUnitAmount": "3.00",
            "sellerNetUnitAmount": "17.00", "shippingAllowancePercentageBps": 500, "termsScheduleId": "sch_2",
            "termsAgreementId": null, "termsResolvedAt": AT,
            "feeQuoteFingerprint": last["feeQuoteFingerprint"], "feeLocks": [first, last],
        })
    );
}

#[test]
fn a_price_the_listing_has_changes_nothing() {
    let decide = |events: &[(&str, Value)], price: &Price| {
        price::decide(&history(events), SELLER, price, Ok(())).unwrap()
    };
    let mut spelled = costs("10.00");
    spelled.currency = " usd ".into();
    assert_eq!(decide(&[created(&[])], &spelled), None);
    spelled.currency = "EUR".into();
    let euros = decide(&[created(&[])], &spelled).unwrap();
    assert_eq!(euros["priceCurrencyCode"], "EUR");
    // Its fees are part of its price.
    let mut stale = lock(2, "10.00", "sch_1");
    stale["marketplaceSalesFeeUnitAmount"] = json!("1.99");
    let locks = json!([stale, lock(1, "10.00", "sch_2")]);
    assert!(decide(&[created(&[("feeLocks", locks)])], &costs("10.00")).is_some());
    // It is the newest price that counts, and the newest locks.
    let raised = json!({
        "priceAmount": "11.00", "priceCurrencyCode": "USD",
        "feeLocks": [lock(2, "11.00", "sch_1"), lock(1, "11.00", "sch_2")],
    });
    let more = json!({ "quantityCap": 4, "feeLocks": [lock(4, "11.00", "sch_3")] });
    let events = [
        created(&[]),
        ("price-updated", raised),
        ("quantity-cap-updated", more),
    ];
    assert_eq!(decide(&events, &costs("11.00")), None);
    let back = decide(&events, &costs("10.00")).unwrap();
    assert_eq!(back["feeLocks"], json!([lock(4, "10.00", "sch_3")]));
}

#[test]
fn a_price_is_refused_in_the_incumbents_words_and_order() {
    let refused = |words| Err(Decision::refused(words));
    let withdrawn = ("withdrawn", json!({}));
    let free = |units| {
        let mut lock = lock(units, "10.00", "sch_1");
        lock["terms"]["marketplaceSalesFeeFixedAmount"] = json!("0.00");
        json!([lock])
    };
    for (events, amount, expected) in [
        (vec![], "20.00", refused(price::NOT_FOUND)),
        (
            vec![created(&[("accountId", json!("acc_other"))])],
            "20.00",
            refused(price::NOT_FOUND),
        ),
        (vec![channel_only()], "20.00", refused(price::CHANNEL_ONLY)),
        // Not the whole record of one.
        (
            vec![created(&[("publicationScope", json!("channel-only"))])],
            "20.00",
            Err(Decision::Unknown),
        ),
        (
            vec![created(&[("priceAmount", Value::Null)])],
            "20.00",
            refused(price::UNPRICED),
        ),
        (
            vec![created(&[("feeLocks", free(3))])],
            "0.00",
            refused(price::FREE),
        ),
        (
            vec![created(&[("feeLocks", free(2))])],
            "0.00",
            refused(price::UNCOVERED),
        ),
        (
            vec![created(&[("feeLocks", free(2))]), withdrawn.clone()],
            "0.00",
            refused(price::WITHDRAWN),
        ),
        // A dollar's fee does not fit, whatever became of the listing.
        (
            vec![created(&[]), withdrawn],
            "0.50",
            refused(price::BELOW_FEE),
        ),
        (vec![created(&[])], "1e+21", refused(price::TERMS)),
        (
            vec![created(&[("feeLocks", Value::Null)])],
            "20.00",
            Err(Decision::Unknown),
        ),
        // A lock that would do at no price.
        (
            vec![created(&[("feeLocks", json!([{ "unitCount": 3 }]))])],
            "0.50",
            Err(Decision::Unknown),
        ),
        (
            vec![created(&[]), ("renamed", json!({}))],
            "20.00",
            Err(Decision::Unknown),
        ),
    ] {
        let decided = price::decide(&history(&events), SELLER, &costs(amount), Ok(()));
        assert_eq!(decided, expected, "{events:?}");
    }
    // What the seller's own terms say comes after what the listing is, and before
    // what its locks say.
    let unquoted = |events: &[(&str, Value)]| {
        let quoted = Err(Decision::refused(price::TERMS));
        price::decide(&history(events), SELLER, &costs("20.00"), quoted)
    };
    assert_eq!(unquoted(&[]), refused(price::NOT_FOUND));
    assert_eq!(unquoted(&[channel_only()]), refused(price::CHANNEL_ONLY));
    let odd = created(&[("feeLocks", Value::Null)]);
    assert_eq!(unquoted(&[odd]), refused(price::TERMS));
    let events = history(&[created(&[])]);
    let coded = |currency: &str| Price {
        currency: currency.into(),
        ..costs("20.00")
    };
    for odd in ["", "US", "USDT", "U$D", "ÜSD"] {
        let decided = price::decide(&events, SELLER, &coded(odd), Ok(()));
        assert_eq!(decided, refused(price::CURRENCY), "{odd}");
    }
}

#[test]
fn a_sender_sees_the_sellers_listing_as_it_is() {
    let listed = |events: &[(&str, Value)]| price::listed(&history(events), "lst_1", SELLER);
    let first = Listed {
        version: 1,
        amount: Some("10.00".into()),
        currency: Some("USD".into()),
        cap: 3,
        withdrawn: false,
    };
    assert_eq!(listed(&[created(&[])]), Ok(Some(first.clone())));
    let locks = json!([lock(4, "11.00", "sch_1")]);
    let raised = json!({ "priceAmount": "11.00", "priceCurrencyCode": "EUR", "feeLocks": &locks });
    let events = [
        created(&[]),
        ("price-updated", raised),
        (
            "quantity-cap-updated",
            json!({ "quantityCap": 4, "feeLocks": locks }),
        ),
        ("withdrawn", json!({})),
    ];
    let last = Listed {
        version: 4,
        amount: Some("11.00".into()),
        currency: Some("EUR".into()),
        cap: 4,
        withdrawn: true,
    };
    assert_eq!(listed(&events), Ok(Some(last)));
    let unpriced = Listed {
        amount: None,
        ..first
    };
    let events = [created(&[("priceAmount", Value::Null)])];
    assert_eq!(listed(&events), Ok(Some(unpriced)));

    let other = created(&[("accountId", json!("acc_other"))]);
    for events in [vec![], vec![other]] {
        assert_eq!(listed(&events), Ok(None));
    }
    for odd in [
        created(&[("priceAmount", json!(10))]),
        created(&[("inventoryItemId", Value::Null)]),
        created(&[("publicationScope", json!("channel-only"))]),
    ] {
        assert_eq!(listed(&[odd]), Err(Decision::Unknown));
    }
}

#[test]
fn a_price_is_quoted_at_the_terms_in_force() {
    let quote = |terms: &Terms, amount: &str| price::quote(terms, 3, amount, AT);
    let known = terms("sch_1");
    assert_eq!(quote(&known, "20.00"), Ok(lock(3, "20.00", "sch_1")));
    let refused = Err(Decision::refused(price::TERMS));
    // A dollar's fee does not fit.
    let below = Err(Decision::refused(price::BELOW_FEE));
    assert_eq!(quote(&known, "0.50"), below);
    assert_eq!(quote(&known, "a lot"), refused);
    let account = known.account.clone().unwrap();
    let changed = |account: Account| Terms {
        account: Some(account),
        ..known.clone()
    };
    let closed = changed(Account {
        status: Some("suspended".into()),
        ..account.clone()
    });
    let founder = changed(Account {
        founders: (
            Some("2026-01-01 00:00:00+00".into()),
            Some("2027-01-01 00:00:00+00".into()),
        ),
        ..account
    });
    let mut twice = known.clone();
    twice.schedules.extend(terms("sch_2").schedules);
    let free = Terms {
        schedules: Vec::new(),
        ..known.clone()
    };
    for unusable in [closed, founder, twice, free] {
        assert_eq!(quote(&unusable, "20.00"), refused, "{unusable:?}");
    }
    // Nobody Commercial Terms knows of yet.
    let nobody = Terms {
        account: None,
        ..known.clone()
    };
    assert_eq!(quote(&nobody, "20.00"), Err(Decision::Unknown));
    // A batch refuses the price instead, and answers for a known seller as the terms do.
    let batched = |terms: &Terms, amount: &str| price::quoted(terms, amount, AT);
    assert_eq!(batched(&nobody, "20.00"), refused.map(|_| ()));
    assert_eq!(batched(&known, "20.00"), Ok(()));
    assert_eq!(batched(&known, "0.50"), below.map(|_| ()));
}

/// What the job asks for of an item it never listed.
fn asked() -> Creation {
    Creation {
        listing: "lst_pricing_rec_new".into(),
        item: "inv_1".into(),
        amount: "20.00".into(),
        currency: "USD".into(),
        cap: 3,
    }
}

fn supply() -> Supply {
    Supply {
        catalog_item: " cat_1 ".into(),
        product: "cat_1::d:o".into(),
        options: json!([{ "dimensionId": " d ", "optionId": "o" }]),
        card: Value::Null,
        location: " Main shelf ".into(),
        ship_from: " HQ ".into(),
        address: json!({
            "name": "Ada", "line1": "1 Main", "city": "Troy", "state": "NY", "postalCode": "12180",
            "country": "us",
        }),
    }
}

/// What a policy asks, with a rule for each least and most number of digits.
fn evidence(certificates: &[(u32, u32)]) -> policy::Snapshot {
    let rule = |(at, (least, most)): (usize, &(u32, u32))| {
        json!({
            "ruleId": format!("rule-{at}"), "explanationCode": "why", "priority": at,
            "selector": {
                "catalogItemIds": [], "productIds": [], "blueprintIds": [], "categoryIds": [], "options": [],
                "gradedItem": null, "priceBand": null,
                "seller": { "minimumReviewCount": null, "badgeKeys": [], "riskLevels": [] },
            },
            "outcome": {
                "minimumPhotoCount": 0, "requiredSlots": [], "sellerTrust": null, "buyerAcknowledgment": "none",
                "certificateNumber": { "minimumDigits": least, "maximumDigits": most },
            },
        })
    };
    let rules: Vec<_> = certificates.iter().enumerate().map(rule).collect();
    let policy = policy::Policy::read(&json!({ "schemaVersion": 1, "rules": rules })).unwrap();
    let facts = policy::Facts {
        catalog_item: "cat_1",
        product: "cat_1::d:o",
        blueprint: None,
        categories: &[],
        options: Some(&[]),
        graded: true,
        price: "20.00",
        reviews: 0,
        badges: &[],
    };
    let snapshot = policy.snapshot(&policy::Document::default(), &facts, AT);
    snapshot.unwrap().unwrap()
}

/// The payload of what `asked` lists of an item `supply` knows.
fn listed(
    asked: &Creation,
    supply: &Supply,
    evidence: &policy::Snapshot,
) -> Result<Value, Decision> {
    let described = Described {
        language: Some(" ".into()),
        title: Some(" Charizard ".into()),
        subtitle: None,
        summary: Some("Holo".into()),
        measure: json!({ "measureVersion": "pm_1" }),
    };
    let lock = lock(3, "20.00", "sch_1");
    create::created(asked, SELLER, supply, &described, &lock, evidence)
}

/// The hashes are those of the incumbent's formula.
#[test]
fn an_attempt_to_list_is_bound_to_its_item_and_its_request() {
    let key = Key::of(
        "pricing_rec",
        &["pricing-recommendation", SELLER, "rec_new"],
    );
    let attempt = |asked: &Creation| Attempt::create(SELLER, &key, asked).unwrap();
    let first = attempt(&asked());
    assert_eq!(
        first.fingerprint,
        "7f88bfcad3acf5627ccef9f3a0962027bdc93515c3891769dd8254ef6977fdb9"
    );
    assert_eq!(
        first.request,
        "84b09347909bd0a5b406d4698992c0693fa85dd000f9594f84a0ad2e84a4c18c"
    );
    let kind = &first.metadata()["marketplaceAttempt"]["mutationKind"];
    assert_eq!(kind, "listing.create");
    let fewer = attempt(&Creation { cap: 2, ..asked() });
    assert_eq!(fewer.fingerprint, first.fingerprint);
    assert_ne!(fewer.request, first.request);
    let unnamed = Creation {
        item: "inv 1".into(),
        ..asked()
    };
    assert!(Attempt::create(SELLER, &key, &unnamed).is_none());
}

#[test]
fn a_listing_on_the_id_is_the_one_that_was_asked_for() {
    let standing = |events: &[(&str, Value)]| create::standing(&history(events), SELLER);
    let refused = Decision::refused;
    let quote = ("feeQuoteFingerprint", json!("fee_1"));
    let quoted = created(std::slice::from_ref(&quote));
    let there = |version| Decision::Succeeded {
        version,
        no_op: true,
    };
    assert_eq!(standing(std::slice::from_ref(&quoted)), there(1));
    let withdrawn = ("withdrawn", json!({}));
    assert_eq!(standing(&[quoted.clone(), withdrawn.clone()]), there(2));
    let other = created(&[quote.clone(), ("accountId", json!("acc_other"))]);
    assert_eq!(standing(&[other]), refused(price::NOT_FOUND));
    assert_eq!(standing(&[channel_only()]), refused(create::SCOPE));
    assert_eq!(standing(&[created(&[])]), refused(create::UNQUOTED));
    // The newest quote is the one it has.
    let unquoted = ("price-updated", json!({ "feeQuoteFingerprint": "" }));
    assert_eq!(standing(&[quoted, unquoted]), refused(create::UNQUOTED));
    assert_eq!(standing(&[withdrawn]), Decision::Unknown);
}

#[test]
fn a_listing_says_what_is_known_of_its_item() {
    let evidence = evidence(&[]);
    let lock = lock(3, "20.00", "sch_1");
    assert_eq!(
        listed(&asked(), &supply(), &evidence).unwrap(),
        json!({
            "listingId": "lst_pricing_rec_new", "accountId": SELLER, "inventoryItemId": "inv_1",
            "catalogItemId": "cat_1", "productId": "cat_1::d:o", "itemLanguageCode": null,
            "itemTitle": "Charizard", "itemSubtitle": null,
            "selectedOptions": [{ "dimensionId": "d", "optionId": "o" }], "productSummary": "Holo",
            "productMeasureSnapshot": { "measureVersion": "pm_1" }, "gradedCard": null,
            "storageLocationName": "Main shelf", "shipFromCode": "HQ",
            "shipFromAddress": {
                "name": "Ada", "company": null, "line1": "1 Main", "line2": null, "city": "Troy",
                "state": "NY", "postalCode": "12180", "country": "US", "phone": null, "email": null,
                "verification": null,
            },
            "priceAmount": "20.00", "priceCurrencyCode": "USD", "marketplaceSalesFeeUnitAmount": "3.00",
            "sellerNetUnitAmount": "17.00", "shippingAllowancePercentageBps": 500, "termsScheduleId": "sch_1",
            "termsAgreementId": null, "termsResolvedAt": AT,
            "feeQuoteFingerprint": lock["feeQuoteFingerprint"], "feeLocks": [lock], "quantityCap": 3,
            "purchaseLimits": {
                "maxUnitsPerOrder": null, "maxUnitsPerDay": null, "maxUnitsPerCustomerAccount": null,
            },
            "evidenceRequirements": evidence.stored, "evidence": [],
        })
    );
}

#[test]
fn a_new_listings_price_is_an_amount_above_nothing() {
    for amount in ["0.01", " 20.00 ", "20"] {
        assert_eq!(price::check(amount), Ok(()), "{amount}");
    }
    for amount in ["0", "0.00"] {
        assert_eq!(price::check(amount), Err(Decision::refused(price::NOTHING)));
    }
    for amount in ["", "-1.00", "1.005", "1e+21", "ten"] {
        let refused = Err(Decision::refused(price::UNREADABLE));
        assert_eq!(price::check(amount), refused, "{amount}");
    }
}

#[test]
fn a_creation_is_refused_in_the_incumbents_words_and_order() {
    let evidence = evidence(&[]);
    let refused = |words: &str| Err(Decision::refused(words));
    let mut asked = Creation {
        amount: "0.00".into(),
        currency: "US".into(),
        cap: 0,
        ..asked()
    };
    let mut known = Supply {
        card: json!({
            "gradingCompany": "PSA", "grade": "10", "certificationNumber": "12\u{7}34",
            "conditionDescriptors": [],
        }),
        address: json!({}),
        ..supply()
    };
    assert_eq!(listed(&asked, &known, &evidence), refused(create::CAP));
    asked.cap = 2_147_483_648;
    assert_eq!(listed(&asked, &known, &evidence), refused(create::OVER));
    asked.cap = 3;
    assert_eq!(listed(&asked, &known, &evidence), refused(create::CONTROL));
    known.card = Value::Null;
    assert_eq!(listed(&asked, &known, &evidence), Err(Decision::Unknown));
    known.address = supply().address;
    assert_eq!(listed(&asked, &known, &evidence), refused(price::FREE));
    asked.amount = "20.00".into();
    assert_eq!(listed(&asked, &known, &evidence), refused(price::CURRENCY));
    asked.currency = " usd ".into();
    let payload = listed(&asked, &known, &evidence).unwrap();
    assert_eq!(payload["priceCurrencyCode"], "USD");

    for options in [json!([{ "dimensionId": "d" }]), json!(["d:o"])] {
        let odd = Supply {
            options,
            ..supply()
        };
        assert_eq!(listed(&asked, &odd, &evidence), Err(Decision::Unknown));
    }
    asked.amount = "a lot".into();
    assert_eq!(listed(&asked, &known, &evidence), Err(Decision::Unknown));
}

#[test]
fn a_certification_number_fits_every_rule_that_matched() {
    let card = |number: Value| {
        json!({
            "gradingCompany": "PSA", "grade": "10", "certificationNumber": number,
            "conditionDescriptors": [" swirl ", "swirl", ""], "population": null,
        })
    };
    let graded = |card: Value, formats: &[(u32, u32)]| {
        let known = Supply { card, ..supply() };
        listed(&asked(), &known, &evidence(formats)).map(|payload| payload["gradedCard"].clone())
    };
    let numbered = |number: &str, formats: &[(u32, u32)]| graded(card(number.into()), formats);
    let mut kept = card("12345678".into());
    kept["conditionDescriptors"] = json!(["swirl"]);
    let spaced = numbered(" 1234\u{a0}5678\u{feff}", &[(8, 10), (6, 8)]);
    assert_eq!(spaced, Ok(kept));
    assert_eq!(
        numbered("AB-12", &[]).unwrap()["certificationNumber"],
        "AB-12"
    );

    let refused = |words: &str| Err(Decision::refused(words));
    // A seller's draft may wait for its number, whatever the rules that matched ask of one.
    let mut waiting = card(Value::Null);
    waiting["conditionDescriptors"] = json!(["swirl"]);
    for none in [Value::Null, json!(""), json!(" \n")] {
        for formats in [&[][..], &[(8, 10)]] {
            assert_eq!(graded(card(none.clone()), formats), Ok(waiting.clone()));
        }
    }
    for control in ["12\u{7}34", "\u{85}"] {
        assert_eq!(numbered(control, &[(1, 4)]), refused(create::CONTROL));
    }
    let digits = "PSA certification numbers must use 8 to 10 digits.";
    for odd in ["1234567", "12345678901", "1234567A", "\u{661}2345678"] {
        assert_eq!(numbered(odd, &[(8, 10)]), refused(digits), "{odd}");
    }
    assert_eq!(numbered("1234567", &[(6, 10), (8, 10)]), refused(digits));
    let mut counted = card("12345678".into());
    counted["population"] = json!({ "populationAtGrade": -1, "populationHigher": null });
    assert_eq!(graded(counted, &[]), refused(create::POPULATION));
    assert_eq!(graded(json!([]), &[]), Err(Decision::Unknown));
    assert_eq!(graded(card(json!(12)), &[]), Err(Decision::Unknown));
}

const DOMAIN_TS: &str = include_str!("../../../domain/domain.ts");
const RUNTIME_TS: &str = include_str!("../../runtime.ts");
const ATTEMPT_TS: &str = include_str!("../../listing-attempt.ts");

const QUERIES_TS: &str = include_str!("../../../read-model/queries.ts");

/// The incumbent's text this port was written from. A change there changes what
/// a command does, so port it before moving its pin.
#[test]
fn the_rules_are_the_incumbent_text() {
    let end = "\n}\n";
    let pins = [
        (
            DOMAIN_TS,
            "function ensurePositiveInteger(",
            "function normalizePercentageBps(",
            0xec64_77ee_c67f_165c,
        ),
        (
            DOMAIN_TS,
            "function isWithinMinimumListingPriceChange(",
            end,
            0x3870_2656_9df5_846e,
        ),
        (
            DOMAIN_TS,
            "    case \"RefreshListingEvidenceRequirements\":",
            "    case \"AutoUnlistListing\": {",
            0x0dab_7d13_8c8a_5a70,
        ),
        (
            RUNTIME_TS,
            "  async function appendAttemptCommand<",
            "  const listingOwner = {",
            0xef10_2c12_4b42_3fab,
        ),
        (
            RUNTIME_TS,
            "  async function commitCapacityBoundListingCommand(",
            "\n  }\n",
            0x5dac_79af_4930_2855,
        ),
        (
            RUNTIME_TS,
            "    publishListing: async (",
            "    operatorUnlistListing: async (",
            0xb974_2cee_1352_31a8,
        ),
        (
            ATTEMPT_TS,
            "export function isRepricingEngineKey(",
            end,
            0x4b9a_0cdc_2d36_6fbd,
        ),
        (
            DOMAIN_TS,
            "function areFeeLockQuotesUnchanged(",
            end,
            0x45a5_652c_c1db_ea6d,
        ),
        (
            DOMAIN_TS,
            "function feeLockProjectionFields(",
            end,
            0xd9a4_7fab_67e6_af40,
        ),
        (
            DOMAIN_TS,
            "    case \"CreateListing\": {",
            "    case \"AcceptListingTargetPrice\": {",
            0x4525_29e3_c03f_5e88,
        ),
        (
            DOMAIN_TS,
            "    case \"UpdateListingPrice\": {",
            "    case \"UpdateListingQuantityCap\": {",
            0x2aad_4a9c_7572_9ba4,
        ),
        (
            DOMAIN_TS,
            "function normalizeCertificationNumber(",
            end,
            0xfdb6_e80b_8339_06d1,
        ),
        (
            DOMAIN_TS,
            "function normalizeGradedCardDetails(",
            end,
            0xeffe_f9d2_f526_ec50,
        ),
        (
            RUNTIME_TS,
            "function classifyListingFailure(",
            end,
            0x65cd_f402_a461_4b2c,
        ),
        (
            RUNTIME_TS,
            "  async function loadOwnedListingState(",
            "\n  }\n",
            0xd626_e201_fc09_b62d,
        ),
        (
            RUNTIME_TS,
            "    loadOwnedListing: async (",
            "\n    },\n",
            0x88e8_f125_f779_4b06,
        ),
        (
            RUNTIME_TS,
            "export function listingCommandRefusal(",
            end,
            0x9a37_b729_1c32_1541,
        ),
        (
            RUNTIME_TS,
            "function normalizePriceAmount(",
            end,
            0x86bd_081f_5390_4551,
        ),
        (
            RUNTIME_TS,
            "  async function quoteListingTerms(",
            "\n  }\n",
            0x13b6_7dae_307d_e09c,
        ),
        (
            RUNTIME_TS,
            "  async function commitListingCreation(",
            "\n  }\n",
            0xdfda_d5b3_c5cd_02f7,
        ),
        (
            RUNTIME_TS,
            "  async function driveBulkPriceUpdates(",
            "\n  }\n",
            0xc52e_c10a_ff47_535e,
        ),
        (
            RUNTIME_TS,
            "  async function createListingWithSource(",
            "  async function addListingPhotos(",
            0x4229_6afd_d729_99e9,
        ),
        (
            RUNTIME_TS,
            "    applyBulkListingPriceUpdates: async (",
            "\n    },\n",
            0xe5f5_5349_9d63_15e8,
        ),
        (
            ATTEMPT_TS,
            "function ownerStream(",
            "export function createListingMutationLookup(",
            0x7530_e659_4060_e9d1,
        ),
        (
            QUERIES_TS,
            "export async function getInventoryItemSupply(",
            end,
            0xf36a_0ee9_7369_b9ae,
        ),
    ];
    pinned(&pins);
}

/// Fails where a text between two of a file's has another hash than it is pinned at.
fn pinned(pins: &[(&str, &str, &str, u64)]) {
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
            (hash != *pin).then(|| format!("{from}: {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

//! The commands of the repricing engine.
use super::*;
use crate::attempt::Mutation;
use crate::engine::{self as commands, Least, MISSING, Planned, Reprice, Repriced};
use chase_sets_marketplace_inventory_supply_runner::listing::Listing;

const NAMED: &str = "repricing:evt_1:cat_1%3A%3Ad%3Ao:lst_1:price";
const PAUSING: &str = "3e1001596ef4feb40901e348cd1c5d4d8e9060eb3192953113d3c59864643be8";
const PUBLISHING: &str = "55a315ebe6840e7f02dbbe6d0205a3cebb91053c6663969a6d016f1854e5e63d";

fn on(status: &str, reason: Option<&str>) -> Planned {
    Planned {
        status: status.into(),
        reason: reason.map(str::to_owned),
    }
}

/// A price of `amount` for the draft at 10.00, with this least change.
fn planned(amount: &str, least: Least) -> Reprice {
    Reprice {
        price: costs(amount),
        from: "10.00".into(),
        planned: on("draft", None),
        least,
    }
}

fn exactly(amount: &str) -> Least {
    Least::Amount(amount.into())
}

fn engine_key(text: &str) -> Key {
    Key::engine(text.into())
}

fn repricing(key: &str) -> Option<Attempt> {
    Attempt::reprice(SELLER, &engine_key(key), &costs("12.50"))
}

/// The hashes are those of the incumbent's formula.
#[test]
fn an_engine_command_is_bound_to_what_it_asks() {
    for (attempt, kind, prefix, fingerprint, request) in [
        (
            repricing(NAMED),
            "listing.update-price",
            NAMED,
            "aa07de9fe074eae6c5b86f0f786a7938a2a4bb7bb9515acaf354aaeb871a230d",
            "00a96ba293caf6dfe34293f872cfa3ceb522d5982cbd0b43b0120ff269ba4537",
        ),
        (
            Attempt::pause(SELLER, &engine_key(PAUSING), "lst_1"),
            "listing.pause",
            "mla_7cc60ceabf04d274697940a702ce9024c0d158ecc87dd21807f2dacb0ca24d53",
            "7cc60ceabf04d274697940a702ce9024c0d158ecc87dd21807f2dacb0ca24d53",
            "5a596805cca6fa5e668350329bd0a701958a1611bb0ae327df35ede39bcb0b56",
        ),
        (
            Attempt::publish(SELLER, &engine_key(PUBLISHING), "lst_1"),
            "listing.publish",
            "mla_21795f59dd44dd1eaacde19fa76e9bab0bcce4e07e7f8c298ec96c2aa2cd0112",
            "21795f59dd44dd1eaacde19fa76e9bab0bcce4e07e7f8c298ec96c2aa2cd0112",
            "df0f2559f43c9317ee9e22ffca13cfe407247524730229c51611ec08fb290ec1",
        ),
    ] {
        let attempt = attempt.unwrap();
        assert_eq!(attempt.prefix(), prefix);
        assert_eq!(
            attempt.metadata(),
            json!({ "marketplaceAttempt": {
                "schemaVersion": 1, "mutationKind": kind, "attemptKeyFingerprint": fingerprint,
                "requestHash": request,
            }})
        );
    }
}

#[test]
fn a_repricing_key_is_of_a_price_and_no_other() {
    assert!(Attempt::pause(SELLER, &engine_key(NAMED), "lst_1").is_none());
    assert!(Attempt::publish(SELLER, &engine_key(NAMED), "lst_1").is_none());
    assert!(repricing(PAUSING).is_none());
    let long = |of: usize| format!("{:x<of$}", "repricing:");
    assert!(repricing(&long(512)).is_some());
    assert!(repricing(&long(513)).is_none());
    assert!(Attempt::pause(SELLER, &engine_key(PAUSING), "lst 1").is_none());
}

/// Whoever asks what became of a command says the hash of what it asked for.
#[test]
fn a_command_is_known_by_its_hash_as_well() {
    let sent = |kind: &str, name: &str| {
        let mutation = Mutation::named(kind).unwrap();
        Attempt::sent(mutation, SELLER, name, "lst_1", "0")
    };
    let known = sent("listing.update-price", NAMED).unwrap();
    let made = repricing(NAMED).unwrap();
    assert_eq!(known.prefix(), made.prefix());
    assert_eq!(known.hashes(), (made.hashes().0, "0"));
    let paused = Attempt::pause(SELLER, &engine_key(PAUSING), "lst_1").unwrap();
    let known = sent("listing.pause", PAUSING).unwrap();
    assert_eq!(known.prefix(), paused.prefix());
    assert_eq!(known.hashes().0, paused.hashes().0);
    assert!(sent("listing.pause", NAMED).is_none());
    assert!(sent("listing.update-price", &format!("{:x<513}", "repricing:")).is_none());
    assert!(sent("listing.pause", "short").is_none());

    // A price that recorded no request cannot be told by a hash.
    let mut events = history(&[
        created(&[]),
        ("price-updated", json!({ "priceAmount": "12.50" })),
    ]);
    events[1].id = format!("{NAMED}:0");
    let bare = Stamped {
        kind: "marketplace.listing.price-updated".into(),
        account: SELLER.into(),
        metadata: json!({}),
    };
    let asked = sent("listing.update-price", NAMED).unwrap();
    let told = asked.receipt(&events, &[bare]);
    assert!(matches!(told, Some(Decision::Conflict(_))), "{told:?}");
}

/// The engine's oldest prices have the key's ids and nothing else of the attempt.
#[test]
fn a_price_without_a_record_is_known_by_what_it_says() {
    let priced = repricing(NAMED).unwrap();
    let paused = Attempt::pause(SELLER, &engine_key(PAUSING), "lst_1").unwrap();
    let receipt = |attempt: &Attempt, kind: &str, id: &str, data: Value| {
        let mut events = history(&[created(&[]), (kind, data)]);
        events[1].id = id.into();
        let bare = Stamped {
            kind: format!("marketplace.listing.{kind}"),
            account: SELLER.into(),
            metadata: json!({}),
        };
        attempt.receipt(&events, &[bare]).unwrap()
    };
    let done = Decision::Succeeded {
        version: 2,
        no_op: false,
    };
    let costs = |amount: &str, currency: &str| json!({ "priceAmount": amount, "priceCurrencyCode": currency });
    let first = format!("{NAMED}:0");
    let price = |data| receipt(&priced, "price-updated", &first, data);
    assert_eq!(price(costs("12.50", "USD")), done);
    assert_eq!(price(costs("12.5", "USD")), done);
    for other in [costs("12.51", "USD"), costs("12.50", "EUR"), json!({})] {
        assert!(matches!(price(other), Decision::Conflict(_)));
    }
    let other = receipt(&priced, "paused", &first, costs("12.50", "USD"));
    assert!(matches!(other, Decision::Conflict(_)), "{other:?}");
    // Only its first event says what was asked.
    let later = format!("{NAMED}:1");
    assert_eq!(receipt(&priced, "price-updated", &later, json!({})), done);
    let bare = format!("{}:0", paused.prefix());
    let bare = receipt(&paused, "paused", &bare, json!({ "reason": MISSING }));
    assert!(matches!(bare, Decision::Conflict(_)), "{bare:?}");
}

type Made = Result<(Option<Value>, bool), Decision>;

fn repriced(events: &[(&str, Value)], asked: &Reprice) -> Made {
    commands::reprice(&history(events), SELLER, asked, Ok(()))
}

/// The amount the draft at 10.00 is given, or `None` for one it keeps.
fn made(amount: &str, least: Least) -> Option<String> {
    let (payload, stands) = repriced(&[created(&[])], &planned(amount, least)).unwrap();
    assert!(stands);
    payload.map(|payload| payload["priceAmount"].as_str().unwrap().to_owned())
}

#[test]
fn a_price_that_changes_too_little_is_not_made() {
    // A change has to be greater than the least.
    for (least, kept, changed) in [
        (exactly("0.00"), ["10.00", "10.00"], ["10.01", "9.99"]),
        (exactly("0.25"), ["10.25", "9.75"], ["10.26", "9.74"]),
        (Least::Share(250), ["10.25", "9.75"], ["10.26", "9.74"]),
        // Half a cent is a cent.
        (Least::Share(5), ["10.01", "9.99"], ["10.02", "9.98"]),
        (Least::Share(4), ["10.00", "10.00"], ["10.01", "9.99"]),
    ] {
        for amount in kept {
            assert_eq!(made(amount, least.clone()), None, "{least:?} {amount}");
        }
        for amount in changed {
            let now = made(amount, least.clone());
            assert_eq!(now.as_deref(), Some(amount), "{least:?}");
        }
    }
}

fn raised(amount: &str) -> (&'static str, Value) {
    let data = json!({
        "priceAmount": amount, "priceCurrencyCode": "USD",
        "feeLocks": [lock(2, amount, "sch_1"), lock(1, amount, "sch_2")],
    });
    ("price-updated", data)
}

/// The share is of the price the listing has, which need not be the planned one.
#[test]
fn a_least_share_is_of_the_price_now() {
    let events = [created(&[]), raised("20.00")];
    let share = |amount: &str| {
        let from = "20.00".into();
        let asked = Reprice {
            from,
            ..planned(amount, Least::Share(250))
        };
        repriced(&events, &asked).unwrap().0
    };
    assert_eq!(share("20.50"), None);
    let payload = share("20.51").unwrap();
    assert_eq!(payload["changeSource"], "repricing-engine");
    assert_eq!(payload["feeLocks"][1], lock(1, "20.51", "sch_2"));
}

/// The incumbent asks for the version only of a change it would write.
#[test]
fn a_change_to_a_listing_that_moved_conflicts() {
    let moved = Err(Decision::Conflict(commands::MOVED.into()));
    let least = || exactly("0.50");
    let events = [created(&[]), raised("11.00")];
    assert_eq!(repriced(&events, &planned("12.00", least())), moved);
    let kept = repriced(&events, &planned("11.50", least()));
    assert_eq!(kept, Ok((None, false)));

    let draft = [created(&[])];
    let elsewhere = |changed: fn(&mut Reprice)| {
        let mut asked = planned("12.00", least());
        changed(&mut asked);
        repriced(&draft, &asked)
    };
    assert_eq!(elsewhere(|asked| asked.planned = on("active", None)), moved);
    let reason = elsewhere(|asked| asked.planned.reason = Some("seller".into()));
    assert_eq!(reason, moved);
    // One cent is another price, and another way to write it is not.
    assert_eq!(elsewhere(|asked| asked.from = "10.01".into()), moved);
    let same = elsewhere(|asked| asked.from = "10".into());
    assert!(matches!(same, Ok((Some(_), true))), "{same:?}");
    // A price in another currency is never too little.
    let euros = elsewhere(|asked| {
        asked.price = Price {
            currency: "EUR".into(),
            ..costs("10.00")
        };
    });
    assert_eq!(euros, moved);

    // What is refused is refused before that.
    let missing = repriced(&[], &planned("12.00", least()));
    assert_eq!(missing, Err(Decision::refused(price::NOT_FOUND)));
    let asked = planned("12.00", least());
    let quoted = Err(Decision::refused(price::TERMS));
    let refused = commands::reprice(&history(&events), SELLER, &asked, quoted.clone());
    assert_eq!(refused.map(|_| ()), quoted);
}

/// What changed nothing about the price or the sale of a listing moves its version alone.
#[test]
fn a_listing_with_other_photos_still_stands() {
    let photos = (
        "evidence-requirements-refreshed",
        json!({ "evidenceRequirements": {} }),
    );
    let events = [created(&[]), photos];
    let kept = repriced(&events, &planned("12.00", exactly("0.50")));
    assert!(matches!(kept, Ok((Some(_), true))), "{kept:?}");
}

#[test]
fn a_publish_waits_for_the_version_its_price_left() {
    let standing = |decision: Decision| Repriced::from(decision).standing;
    let done = |no_op| Decision::Succeeded { version: 7, no_op };
    assert_eq!(standing(done(false)), Some(7));
    assert_eq!(standing(done(true)), Some(7));
    assert_eq!(standing(Decision::Unknown), None);
}

fn listing(events: &[(&str, Value)]) -> Listing {
    let events = history(events);
    price::owned(&events, "lst_1", SELLER).unwrap().unwrap().1
}

fn on_sale() -> (&'static str, Value) {
    ("published", json!({}))
}

fn paused(reason: &str) -> (&'static str, Value) {
    ("paused", json!({ "reason": reason }))
}

#[test]
fn a_listing_stands_while_its_sale_is_as_planned() {
    let active = listing(&[created(&[]), on_sale()]);
    assert!(on("active", None).stands(&active));
    assert!(!on("paused", None).stands(&active));
    let waiting = listing(&[created(&[]), on_sale(), paused(MISSING)]);
    assert!(on("paused", Some(MISSING)).stands(&waiting));
    assert!(!on("paused", Some("seller")).stands(&waiting));
    assert!(!on("active", None).stands(&waiting));
    let withdrawn = listing(&[created(&[]), ("withdrawn", json!({}))]);
    assert!(on("withdrawn", None).stands(&withdrawn));
}

#[test]
fn a_listing_is_paused_once() {
    let pause = |events: &[(&str, Value)]| commands::pause(&listing(events), MISSING);
    let made = Ok(Some(json!({ "reason": "policy-input-missing" })));
    assert_eq!(pause(&[created(&[]), on_sale()]), made);
    assert_eq!(pause(&[created(&[]), on_sale(), paused(MISSING)]), Ok(None));
    assert_eq!(pause(&[created(&[]), paused("seller")]), made);
    let refused = Err(Decision::refused(commands::INACTIVE));
    assert_eq!(pause(&[created(&[])]), refused);
    assert_eq!(pause(&[created(&[]), ("withdrawn", json!({}))]), refused);
}

/// Whatever pauses it next is kept for when it offers units again, and once.
#[test]
fn a_sold_out_listing_stays_sold_out() {
    let sold = |before: Option<&str>| {
        let reason = json!({ "reason": "quantity-sold", "reasonBeforeSold": before });
        listing(&[created(&[]), on_sale(), ("paused", reason)])
    };
    let kept = json!({ "reason": "quantity-sold", "reasonBeforeSold": "policy-input-missing" });
    for before in [None, Some("seller"), Some("channel-inbound-dark")] {
        assert_eq!(
            commands::pause(&sold(before), MISSING),
            Ok(Some(kept.clone()))
        );
    }
    assert_eq!(commands::pause(&sold(Some(MISSING)), MISSING), Ok(None));
    assert!(on("paused", Some("quantity-sold")).stands(&sold(None)));
    let refused = Err(Decision::refused(commands::SOLD_OUT));
    assert_eq!(commands::offered(&sold(Some(MISSING))), refused);

    // It is refused for that before what it lacks, and after what it is.
    let gone = ("paused", json!({ "reason": "quantity-sold" }));
    let uncertified = ("gradedCard", json!({ "certificationNumber": "" }));
    let lacking = listing(&[created(&[uncertified]), gone.clone()]);
    assert_eq!(commands::offered(&lacking), refused);
    let elsewhere = listing(&[channel_only(), gone.clone()]);
    let elsewhere = commands::offered(&elsewhere);
    assert_eq!(elsewhere, Err(Decision::refused(price::CHANNEL_ONLY)));

    // With units again it is a listing that waits, and then one on sale.
    let waiting = listing(&[created(&[]), gone, paused(MISSING)]);
    assert_eq!(commands::pause(&waiting, MISSING), Ok(None));
    assert_eq!(commands::offered(&waiting), Ok("10.00"));
}

#[test]
fn a_listing_goes_on_sale_with_all_it_needs() {
    let offered = |changed: &[(&str, Value)]| {
        let listing = listing(&[created(changed), paused(MISSING)]);
        commands::offered(&listing).map(str::to_owned)
    };
    let refused = |words: &str| Err(Decision::refused(words));
    assert_eq!(offered(&[]), Ok("10.00".into()));
    let slab = |number: &str| json!({ "gradingCompany": "PSA", "certificationNumber": number });
    let uncertified = ("gradedCard", slab(""));
    let unpriced = ("priceAmount", Value::Null);
    let unmeasured = ("productMeasureSnapshot", Value::Null);
    // What it lacks first is what the refusal names.
    let lacking = [uncertified, unpriced.clone(), unmeasured.clone()];
    assert_eq!(offered(&lacking), refused(commands::UNCERTIFIED));
    assert_eq!(offered(&lacking[1..]), refused(commands::UNPRICED));
    assert_eq!(offered(&[unmeasured]), refused(commands::UNMEASURED));
    let certified = ("gradedCard", slab("12345678"));
    assert_eq!(offered(&[certified]), Ok("10.00".into()));
    assert_eq!(
        offered(&[("priceCurrencyCode", json!(""))]),
        refused(commands::UNPRICED)
    );
    let elsewhere = listing(&[channel_only()]);
    let elsewhere = commands::offered(&elsewhere).map(str::to_owned);
    assert_eq!(elsewhere, refused(price::CHANNEL_ONLY));
}

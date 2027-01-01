use super::*;
use crate::draft::{
    CREATED, Described, Found, ShipsFrom, attempt, created, faithful, graded, imported, seller,
    untouched,
};
use crate::receipt::{Source, Stored, build, replay};
use crate::supply::{Recorded, Row, options};
use chase_sets_marketplace_inventory_supply_runner::policy::Digits;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

/// Every hash and canonical text below is what the incumbent makes of this
/// message.
const INTENT: &str = "a464f4f5d2f27b5c774cb13d55a1839e04a4c4466851c11a774b339d216aa144";
const ATTEMPT: &str = "b9c134f987206d39dd6a1b4ea0697be4d8408210b8758057cf9f01de5cb3eed8";
const REQUEST: &str = "0e7857025af352c6a45e00c05a1b0378f470139f1cfb980d72cdd2a70865049a";
const ADDRESS: &str = r#"{"city":"Testville","company":null,"country":"US","email":null,"line1":"1 Test Way","line2":null,"name":"Fixture Shop","phone":null,"postalCode":"55001","state":"MN","verification":{"checkedAt":"2026-12-24T09:00:00.000Z","source":"fixture","status":"corrected","suggestedAddress":{"city":"Testville","company":null,"country":"US","email":null,"line1":"1 Test Way","line2":null,"name":"Fixture Shop","phone":null,"postalCode":"55001-0001","state":"MN"}}}"#;
const AT: &str = "2026-12-24T10:00:00.000Z";
/// `AT` in milliseconds.
const MS: i64 = 1_798_106_400_000;

fn given() -> Value {
    json!({
        "schemaVersion": "inventory-draft-listing/v1",
        "messageId": "imr_ROW-1",
        "authority": { "tenantId": "tnt_1", "accountId": "acc_1", "performedByUserId": "usr_1" },
        "snapshot": {
            "importBatchId": "imb_1",
            "importRowId": "imr_ROW-1",
            "committedAt": "2026-12-24T10:00:00.1239+02:00",
            "inventoryItemId": "itm_1",
            "catalogItemId": "cat_1",
            "productId": " cat_1::finish:foil ",
            "selectedOptions": [
                { "dimensionId": "finish", "optionId": " foil " },
                { "dimensionId": "Condition", "optionId": "nm" },
            ],
            "storageLocationId": "loc_1",
            "storageLocationName": "\u{a0}Shelf A\u{feff}",
            "shipFromCode": "US-MN",
            "shipFromAddress": {
                "name": " Fixture Shop ", "line1": "1 Test Way", "line2": null,
                "city": "Testville", "state": "MN", "postalCode": "55001", "country": "US",
                "verification": {
                    "status": "corrected",
                    "source": " fixture ",
                    "checkedAt": "2026-12-24T09:00:00Z",
                    "buyerDecision": null,
                    "suggestedAddress": {
                        "name": "Fixture Shop", "line1": "1 Test Way", "city": "Testville",
                        "state": "MN", "postalCode": "55001-0001", "country": "US",
                    },
                    "messages": [],
                },
            },
            "totalQuantity": 4.0,
            "acquisitionCostAmount": "007.5",
            "priceAmount": "0012.5",
            "priceCurrencyCode": " usd ",
            "quantityCap": 3,
        },
    })
}

fn owner() -> Authority {
    Authority {
        tenant_id: "tnt_1".into(),
        account_id: "acc_1".into(),
        performed_by_user_id: "usr_1".into(),
    }
}

fn message() -> Message {
    Message::read(&given(), &owner()).unwrap()
}

/// The message with the member at `path` set.
fn edited(path: &str, value: Value) -> Value {
    let mut message = given();
    let (parents, last) = path.rsplit_once('.').unwrap_or(("", path));
    let parent = parents.split('.').filter(|name| !name.is_empty());
    parent.fold(&mut message, |at, name| &mut at[name])[last] = value;
    message
}

/// Whether the contract takes the edited message, for whichever authority it
/// then names.
fn accepted(path: &str, value: Value) -> bool {
    let message = edited(path, value);
    let named = |name: &str| message["authority"][name].as_str().unwrap_or("").to_owned();
    let owner = Authority {
        tenant_id: named("tenantId"),
        account_id: named("accountId"),
        performed_by_user_id: named("performedByUserId"),
    };
    Message::read(&message, &owner).is_some()
}

#[test]
fn a_message_is_read_as_the_contract_parses_it() {
    let message = message();
    assert_eq!(message.intent, INTENT);
    assert_eq!(message.id(), "imr_ROW-1");
    assert_eq!(message.listing, "lst_ROW-1");
    assert_eq!(
        *message.options(),
        json!([
            { "dimensionId": "Condition", "optionId": "nm" },
            { "dimensionId": "finish", "optionId": "foil" },
        ])
    );
    let snapshot = &message.snapshot;
    assert_eq!(snapshot.storage_location_name, "Shelf A");
    assert_eq!(snapshot.acquisition_cost_amount.as_deref(), Some("7.50"));
    assert_eq!(snapshot.price_amount, "12.50");
    assert_eq!((snapshot.total_quantity, snapshot.quantity_cap), (4, 3));
}

#[test]
fn the_contracts_verdicts_are_the_incumbents() {
    let long = |prefix: &str, count: usize| format!("{prefix}{}", "a".repeat(count));
    let option =
        |dimension: &str, option: &str| json!({ "dimensionId": dimension, "optionId": option });
    let many: Vec<Value> = (0..65).map(|n| option(&format!("d{n}"), "o")).collect();
    let account = "authority.accountId";
    let committed = "snapshot.committedAt";
    let place = "snapshot.storageLocationName";
    let price = "snapshot.priceAmount";
    let total = "snapshot.totalQuantity";
    for (path, value) in [
        (account, json!("acc_1_2")),
        (account, json!(long("acc_", 180))),
        (total, json!(2_147_483_647)),
        (price, json!("9999999999.99")),
        ("snapshot.acquisitionCostAmount", Value::Null),
        ("snapshot.acquisitionCostAmount", json!("0")),
        ("snapshot.priceCurrencyCode", json!("\u{df}d")),
        (place, json!(format!(" {} ", "\u{1f600}".repeat(128)))),
        ("snapshot.selectedOptions", json!([])),
        ("snapshot.shipFromAddress.verification", Value::Null),
    ] {
        assert!(accepted(path, value.clone()), "{path} {value}");
    }
    for (path, value) in [
        (account, json!("acc")),
        (account, json!("Acc_1")),
        (account, json!("acc_1\n")),
        (account, json!(long("acc_", 181))),
        ("snapshot.importRowId", json!("row_ROW-1")),
        ("snapshot.importRowId", json!("imr_ROW-2")),
        (committed, json!("2026-12-24T10:00:00")),
        (committed, json!("2026-12-24 10:00:00Z")),
        (committed, json!("2026-12-24T10:00:00z")),
        (committed, json!("2026-12-24t10:00:00Z")),
        (committed, json!("2026-12-24T10:00:00+02")),
        (committed, json!("2026-02-30T10:00:00Z")),
        (committed, json!("2026-12-24T10:00Z")),
        ("snapshot.quantityCap", json!(0)),
        ("snapshot.quantityCap", json!(1.5)),
        ("snapshot.quantityCap", json!("1")),
        ("snapshot.quantityCap", json!(5)),
        (total, json!(2_147_483_648_i64)),
        (price, json!("0.00")),
        (price, json!("1.234")),
        (price, json!(".5")),
        (price, json!("5.")),
        (price, json!("10000000000")),
        ("snapshot.priceCurrencyCode", json!("us")),
        (place, json!(" \u{a0}")),
        (place, json!(long("", 257))),
        (
            "snapshot.selectedOptions",
            json!([option("finish", "a"), option(" finish", "b")]),
        ),
        (
            "snapshot.selectedOptions",
            json!([{ "dimensionId": "a", "optionId": "b", "extra": 1 }]),
        ),
        ("snapshot.selectedOptions", json!(many)),
        ("snapshot.shipFromAddress.country", json!("us")),
        ("snapshot.shipFromAddress.country", json!("US ")),
        ("snapshot.shipFromAddress.company", json!("")),
        (
            "snapshot.shipFromAddress.verification.messages",
            Value::Null,
        ),
        (
            "snapshot.shipFromAddress.verification.messages",
            json!([" "]),
        ),
        (
            "snapshot.shipFromAddress.verification.status",
            json!("unknown"),
        ),
        (
            "snapshot.shipFromAddress.verification.suggestedAddress.verification",
            Value::Null,
        ),
        ("snapshot.extra", json!(1)),
        ("schemaVersion", json!("inventory-draft-listing/v2")),
    ] {
        assert!(!accepted(path, value.clone()), "{path} {value}");
    }
}

/// The incumbent takes both of these.
#[test]
fn a_time_outside_the_shared_parser_is_refused() {
    let committed = "snapshot.committedAt";
    assert!(accepted(committed, json!("2026-12-24T10:00:00.123456789Z")));
    assert!(!accepted(
        committed,
        json!("2026-12-24T10:00:00.1234567890Z")
    ));
    assert!(!accepted(committed, json!("0999-12-24T10:00:00Z")));
}

#[test]
fn a_message_belongs_to_the_authority_it_is_delivered_for() {
    for other in [
        Authority {
            tenant_id: "tnt_2".into(),
            ..owner()
        },
        Authority {
            account_id: "acc_2".into(),
            ..owner()
        },
        Authority {
            performed_by_user_id: "usr_2".into(),
            ..owner()
        },
    ] {
        assert!(Message::read(&given(), &other).is_none());
    }
    for nothing in [Value::Null, json!([]), json!("imr_ROW-1"), json!({})] {
        assert!(Message::read(&nothing, &owner()).is_none());
    }
}

#[test]
fn the_attempt_is_the_incumbents() {
    let (prefix, metadata) = attempt(&message());
    assert_eq!(prefix, format!("mla_{ATTEMPT}"));
    assert_eq!(
        metadata,
        json!({ "marketplaceAttempt": {
            "schemaVersion": 1,
            "mutationKind": "listing.create",
            "attemptKeyFingerprint": ATTEMPT,
            "requestHash": REQUEST,
        } })
    );
}

fn lock() -> Value {
    json!({
        "unitCount": 3,
        "marketplaceSalesFeeUnitAmount": "1.10",
        "sellerNetUnitAmount": "11.40",
        "feeQuoteFingerprint": "fee_1",
        "terms": {
            "termsScheduleId": "sch_1",
            "termsAgreementId": null,
            "termsResolvedAt": AT,
            "shippingAllowancePercentageBps": 500,
        },
    })
}

fn ships() -> ShipsFrom {
    let snapshot = message().snapshot;
    ShipsFrom {
        name: snapshot.storage_location_name,
        code: snapshot.ship_from_code,
        address: address::normalize(&snapshot.ship_from_address).unwrap(),
    }
}

fn draft() -> Value {
    shipped(&ships())
}

fn shipped(ships: &ShipsFrom) -> Value {
    let described = Described {
        language: Some(" ".into()),
        title: Some(" Fixture card ".into()),
        subtitle: None,
        summary: Some("Finish: Foil".into()),
        measure: json!({ "productId": "cat_1::finish:foil" }),
    };
    let asked = json!({ "rules": [] });
    let chosen = message().options().clone();
    let graded = Value::Null;
    created(
        &message(),
        ships,
        &described,
        chosen,
        graded,
        &lock(),
        &asked,
    )
}

#[test]
fn a_draft_says_what_its_message_its_item_and_its_fees_do() {
    let draft = draft();
    assert_eq!(js::identity(&draft["shipFromAddress"]), ADDRESS);
    let expected = [
        ("listingId", json!("lst_ROW-1")),
        ("accountId", json!("acc_1")),
        ("inventoryItemId", json!("itm_1")),
        ("catalogItemId", json!("cat_1")),
        ("productId", json!("cat_1::finish:foil")),
        ("selectedOptions", message().options().clone()),
        ("gradedCard", Value::Null),
        ("itemLanguageCode", Value::Null),
        ("itemTitle", json!("Fixture card")),
        ("itemSubtitle", Value::Null),
        ("productSummary", json!("Finish: Foil")),
        (
            "productMeasureSnapshot",
            json!({ "productId": "cat_1::finish:foil" }),
        ),
        ("storageLocationName", json!("Shelf A")),
        ("shipFromCode", json!("US-MN")),
        ("priceAmount", json!("12.50")),
        ("priceCurrencyCode", json!("USD")),
        ("quantityCap", json!(3)),
        (
            "purchaseLimits",
            json!({
                "maxUnitsPerOrder": null,
                "maxUnitsPerDay": null,
                "maxUnitsPerCustomerAccount": null,
            }),
        ),
        ("marketplaceSalesFeeUnitAmount", json!("1.10")),
        ("sellerNetUnitAmount", json!("11.40")),
        ("shippingAllowancePercentageBps", json!(500)),
        ("termsScheduleId", json!("sch_1")),
        ("termsAgreementId", Value::Null),
        ("termsResolvedAt", json!(AT)),
        ("feeQuoteFingerprint", json!("fee_1")),
        ("feeLocks", json!([lock()])),
        ("evidenceRequirements", json!({ "rules": [] })),
        ("evidence", json!([])),
    ];
    // The address above is the one other member.
    assert_eq!(draft.as_object().unwrap().len(), expected.len() + 1);
    for (name, value) in expected {
        assert_eq!(draft[name], value, "{name}");
    }
}

/// Inventory's facts can have changed the location since the message was written.
#[test]
fn a_draft_ships_from_where_its_location_is_now() {
    let mut address = ships().address;
    address["line1"] = json!("2 New Street");
    let moved = shipped(&ShipsFrom {
        name: " Shelf B ".into(),
        code: "US-WI".into(),
        address: address.clone(),
    });
    assert_eq!(moved["storageLocationName"], "Shelf B");
    assert_eq!(moved["shipFromCode"], "US-WI");
    assert_eq!(moved["shipFromAddress"], address);
    let mut here = draft();
    for name in ["storageLocationName", "shipFromCode", "shipFromAddress"] {
        here[name] = moved[name].clone();
    }
    assert_eq!(moved, here);
}

fn found(payload: Value) -> Found {
    Found {
        kind: CREATED.into(),
        authority: owner(),
        version: 1,
        payload,
    }
}

fn altered(name: &str, value: Value) -> Found {
    let mut payload = draft();
    payload[name] = value;
    found(payload)
}

#[test]
fn only_an_untouched_draft_gets_its_first_receipt() {
    let message = message();
    let fingerprint = |found: &Found| untouched(&message, found);
    assert_eq!(fingerprint(&found(draft())).as_deref(), Some("fee_1"));
    // What the message does not decide may differ, and so may the options' order.
    let titled = altered("itemTitle", json!("Another title"));
    assert_eq!(fingerprint(&titled).as_deref(), Some("fee_1"));
    let mut options = message.options().as_array().unwrap().clone();
    options.reverse();
    let reversed = altered("selectedOptions", json!(options));
    assert_eq!(fingerprint(&reversed).as_deref(), Some("fee_1"));

    let twice = [options[0].clone(), options[0].clone()];
    let mut wide = options.clone();
    wide[0]["label"] = json!("Foil");
    for changed in [
        altered("priceAmount", json!("12.5")),
        altered("quantityCap", json!(2)),
        altered("gradedCard", json!({})),
        altered(
            "shipFromAddress",
            message.snapshot.ship_from_address.clone(),
        ),
        altered("selectedOptions", Value::Null),
        altered("selectedOptions", json!(twice)),
        altered("selectedOptions", json!(wide)),
        altered("selectedOptions", json!([{ "dimensionId": "finish" }])),
        altered(
            "selectedOptions",
            json!([{ "dimensionId": "finish", "optionId": " " }]),
        ),
        altered("feeQuoteFingerprint", json!("")),
        altered("feeQuoteFingerprint", Value::Null),
        Found {
            version: 2,
            ..found(draft())
        },
        Found {
            kind: "marketplace.listing.published".into(),
            ..found(draft())
        },
        Found {
            authority: Authority {
                performed_by_user_id: "usr_2".into(),
                ..owner()
            },
            ..found(draft())
        },
    ] {
        assert_eq!(fingerprint(&changed), None, "{changed:?}");
    }
    // JavaScript tells a member that is not there from one that is null.
    let mut absent = draft();
    absent.as_object_mut().unwrap().remove("gradedCard");
    assert_eq!(fingerprint(&found(absent)), None);
}

fn stored(receipt: &Value) -> Stored {
    Stored {
        authority: owner(),
        listing: "lst_ROW-1".into(),
        intent: INTENT.into(),
        receipt: receipt.clone(),
        accepted: Some(MS),
    }
}

#[test]
fn a_receipt_answers_its_own_message_only() {
    let message = message();
    let receipt = build(&message, "fee_1", AT, Source::Message).unwrap();
    assert_eq!(
        receipt,
        json!({
            "schemaVersion": "inventory-draft-listing-receipt/v1",
            "messageVersion": "inventory-draft-listing/v1",
            "messageId": "imr_ROW-1",
            "tenantId": "tnt_1",
            "accountId": "acc_1",
            "performedByUserId": "usr_1",
            "importBatchId": "imb_1",
            "importRowId": "imr_ROW-1",
            "intentHash": INTENT,
            "listingId": "lst_ROW-1",
            "listingVersion": 1,
            "feeQuoteFingerprint": "fee_1",
            "acceptedAt": AT,
            "source": "message",
        })
    );
    assert_eq!(build(&message, " ", AT, Source::Message), None);
    assert_eq!(replay(&message, &stored(&receipt)), Some(receipt.clone()));
    let legacy = build(&message, "fee_1", AT, Source::LegacyDraft).unwrap();
    assert_eq!(legacy["source"], "legacy-draft");
    assert_eq!(replay(&message, &stored(&legacy)), Some(legacy));

    // The contract reads the stored receipt too: it trims the one and rewrites
    // the other.
    let mut loose = receipt.clone();
    loose["feeQuoteFingerprint"] = json!(" fee_1 ");
    loose["acceptedAt"] = json!("2026-12-24T12:00:00+02:00");
    assert_eq!(replay(&message, &stored(&loose)), Some(receipt.clone()));

    let sound = stored(&receipt);
    for row in [
        Stored {
            authority: Authority {
                account_id: "acc_2".into(),
                ..owner()
            },
            ..sound.clone()
        },
        Stored {
            listing: "lst_ROW-2".into(),
            ..sound.clone()
        },
        Stored {
            intent: INTENT.replace('a', "b"),
            ..sound.clone()
        },
        Stored {
            accepted: Some(MS + 1),
            ..sound.clone()
        },
        Stored {
            accepted: None,
            ..sound.clone()
        },
    ] {
        assert_eq!(replay(&message, &row), None, "{row:?}");
    }
    for (name, value) in [
        ("importBatchId", json!("imb_2")),
        ("intentHash", json!(INTENT.replace('a', "b"))),
        ("listingVersion", json!(2)),
        ("feeQuoteFingerprint", json!("")),
        ("acceptedAt", json!("2026-12-24T10:00:00.001Z")),
        ("source", json!("other")),
        ("extra", Value::Null),
    ] {
        let mut changed = receipt.clone();
        changed[name] = value;
        assert_eq!(replay(&message, &stored(&changed)), None, "{name}");
    }
    let mut short = receipt;
    short.as_object_mut().unwrap().remove("tenantId");
    assert_eq!(replay(&message, &stored(&short)), None);
}

fn card() -> Value {
    json!({
        "gradingCompany": "PSA",
        "grade": "10",
        "certificationNumber": "0001",
        "population": {
            "populationAtGrade": 4, "populationHigher": null, "source": " fixture ", "asOf": " ",
        },
        "conditionDescriptors": [" Clean ", "", "Clean", "Sharp"],
    })
}

#[test]
fn a_recorded_card_is_read_as_the_incumbent_reads_it() {
    assert_eq!(
        graded(&card()),
        Ok(json!({
            "gradingCompany": "PSA",
            "grade": "10",
            "certificationNumber": null,
            "population": {
                "populationAtGrade": 4, "populationHigher": null, "source": "fixture", "asOf": null,
            },
            "conditionDescriptors": ["Clean", "Sharp"],
        }))
    );
    // The item's row gives anything but an object or a list back as no card.
    for none in [Value::Null, json!("PSA 10"), json!(10), json!(true)] {
        assert_eq!(graded(&none), Ok(Value::Null));
    }
    let with = |name: &str, value: Value| {
        let mut card = card();
        card[name] = value;
        graded(&card)
    };
    let population =
        |value: Value| with("population", value).map(|card| card["population"].clone());
    for none in [Value::Null, json!(0), json!("")] {
        assert_eq!(population(none), Ok(Value::Null));
    }
    for (counted, refused) in [
        (
            json!({ "populationAtGrade": -1, "populationHigher": 0 }),
            Refused::Rejected,
        ),
        (
            json!({ "populationAtGrade": 1.5, "populationHigher": 0 }),
            Refused::Rejected,
        ),
        (
            json!({ "populationAtGrade": "1", "populationHigher": 0 }),
            Refused::Rejected,
        ),
        (json!({ "populationAtGrade": 1 }), Refused::Rejected),
        (json!("many"), Refused::Rejected),
        // Its texts are read before its counts are checked.
        (
            json!({ "populationAtGrade": -1, "source": 1 }),
            Refused::Failed,
        ),
    ] {
        assert_eq!(population(counted), Err(refused));
    }
    assert_eq!(graded(&json!([])), Err(Refused::Failed));
    for descriptors in [Value::Null, json!("Clean"), json!([1])] {
        assert_eq!(
            with("conditionDescriptors", descriptors),
            Err(Refused::Failed)
        );
    }
}

/// What a draft for `item` makes of the card with the number `recorded`.
fn numbered(item: &str, recorded: Value, formats: &[(u32, u32)]) -> Result<Value, Refused> {
    let input = edited("snapshot.inventoryItemId", json!(item));
    let message = Message::read(&input, &owner()).unwrap();
    let formats: Vec<Digits> = formats
        .iter()
        .map(|&(minimum_digits, maximum_digits)| Digits {
            minimum_digits,
            maximum_digits,
        })
        .collect();
    let mut card = card();
    card["conditionDescriptors"] = json!(["Clean"]);
    card["population"] = Value::Null;
    card["certificationNumber"] = recorded;
    let draft = imported(&card, &message.snapshot, &formats)?;
    // The number is all that may differ, and the draft is the recorded card with it.
    assert!(faithful(&card, &draft), "{draft}");
    card["certificationNumber"] = draft["certificationNumber"].clone();
    assert_eq!(draft, card);
    Ok(draft["certificationNumber"].clone())
}

#[test]
fn a_draft_takes_the_number_of_an_item_its_own_row_made() {
    let own = |recorded: &str, formats: &[(u32, u32)]| {
        numbered("inv_ROW-1", json!(recorded), formats).unwrap()
    };
    assert_eq!(own("12345678", &[]), "12345678");
    assert_eq!(own("12345678", &[(8, 10), (6, 8)]), "12345678");
    assert_eq!(own(" 1234\u{a0}5678\u{feff}", &[(8, 10)]), "12345678");
    // Without a format any text is a number.
    assert_eq!(own("AB-12", &[]), "AB-12");
}

#[test]
fn a_draft_is_made_without_a_number_that_does_not_fit() {
    for odd in [
        "1234567",
        "12345678901",
        "1234567A",
        "\u{661}2345678",
        "",
        " \n",
    ] {
        let draft = numbered("inv_ROW-1", json!(odd), &[(8, 10)]);
        assert_eq!(draft, Ok(Value::Null), "{odd}");
    }
    let both = numbered("inv_ROW-1", json!("1234567"), &[(6, 10), (8, 10)]);
    assert_eq!(both, Ok(Value::Null));
    for control in ["1234\u{7}5678", "\u{85}"] {
        let draft = numbered("inv_ROW-1", json!(control), &[]);
        assert_eq!(draft, Ok(Value::Null));
    }
    let none = numbered("inv_ROW-1", Value::Null, &[(8, 10)]);
    assert_eq!(none, Ok(Value::Null));
    // The incumbent trims it, and only a text can be.
    for unread in [json!(12_345_678), json!(false), json!([])] {
        let draft = numbered("inv_ROW-1", unread, &[]);
        assert_eq!(draft, Err(Refused::Failed));
    }
}

#[test]
fn a_draft_for_an_item_its_row_only_added_to_has_no_number() {
    // Another row's, one with another prefix, and one that differs in case.
    for item in ["inv_ROW-2", "itm_ROW-1", "inv_row-1"] {
        for recorded in [json!("12345678"), json!(12)] {
            assert_eq!(numbered(item, recorded, &[]), Ok(Value::Null), "{item}");
        }
    }
    // Whatever the row, an item without a card makes a draft without one.
    let own = edited("snapshot.inventoryItemId", json!("inv_ROW-1"));
    let own = Message::read(&own, &owner()).unwrap().snapshot;
    assert_eq!(imported(&Value::Null, &own, &[]), Ok(Value::Null));
    assert_eq!(imported(&json!([]), &own, &[]), Err(Refused::Failed));
    // The number is read before the population is checked.
    let mut card = card();
    card["population"] = json!({ "populationAtGrade": -1, "populationHigher": 0 });
    assert_eq!(imported(&card, &own, &[]), Err(Refused::Rejected));
    card["certificationNumber"] = json!(1);
    assert_eq!(imported(&card, &own, &[]), Err(Refused::Failed));
}

#[test]
fn a_card_the_draft_changes_is_not_the_recorded_one() {
    let clean = json!({
        "gradingCompany": "PSA",
        "grade": "10",
        "certificationNumber": "0001",
        "population": null,
        "conditionDescriptors": ["Clean"],
    });
    let same = |recorded: &Value| faithful(recorded, &graded(recorded).unwrap());
    assert!(same(&clean));
    // Trimmed texts, a repeat, a member the draft drops and one it adds.
    assert!(!same(&card()));
    let mut extra = clean.clone();
    extra["label"] = json!("Fixture");
    assert!(!same(&extra));
    let mut short = clean;
    short.as_object_mut().unwrap().remove("population");
    assert!(!same(&short));
    for none in [Value::Null, json!(0), json!(""), json!(false)] {
        assert!(same(&none));
    }
    // A card that is a text is recorded, and the draft has none.
    assert!(!same(&json!("PSA 10")));
}

fn answer() -> Value {
    json!({
        "gradedCard": null,
        "catalogItemId": "cat_1",
        "productId": "cat_1::finish:foil",
        "storageLocationId": "loc_1",
        "totalQuantity": 4,
        "acquisitionCostAmount": " 007.5 ",
        "acquisitionCostCurrencyCode": "USD",
        "streamVersion": 3,
    })
}

#[test]
fn an_answer_is_read_with_its_cost_as_the_incumbent_reads_it() {
    let with = |amount: Value, currency: Value| {
        let mut answer = answer();
        answer["acquisitionCostAmount"] = amount;
        answer["acquisitionCostCurrencyCode"] = currency;
        Recorded::read(&answer).map(|recorded| recorded.cost)
    };
    let read = Recorded::read(&answer()).unwrap();
    assert_eq!((read.quantity, read.version), (4, 3));
    let (usd, none) = (json!("USD"), Value::Null);
    let cost = |amount: &str| (Some(amount.to_owned()), Some("USD".to_owned()));
    assert_eq!(read.cost, cost("7.50"));
    for (given, kept) in [
        ("0", "0.00"),
        ("00000000000012.34", "12.34"),
        ("9999999999.99", "9999999999.99"),
    ] {
        assert_eq!(with(json!(given), usd.clone()), Ok(cost(kept)), "{given}");
    }
    assert_eq!(with(none.clone(), none.clone()), Ok((None, None)));
    let unnamed = (Some("7.00".to_owned()), None);
    assert_eq!(with(json!("7"), none.clone()), Ok(unnamed));
    for amount in ["", "-1", "1.", ".5", "1.234", "1,00", "10000000000"] {
        assert_eq!(
            with(json!(amount), usd.clone()),
            Err(Refused::Failed),
            "{amount}"
        );
    }
    for (amount, currency) in [
        (json!(7), usd.clone()),
        (none, usd),
        (json!("7"), json!("usd")),
        (json!("7"), json!("US")),
    ] {
        assert_eq!(with(amount, currency), Err(Refused::Failed));
    }
    for name in [
        "catalogItemId",
        "productId",
        "storageLocationId",
        "totalQuantity",
        "streamVersion",
    ] {
        let mut answer = answer();
        answer[name] = Value::Null;
        assert_eq!(Recorded::read(&answer), Err(Refused::Failed), "{name}");
    }
}

/// The row of the message's own item.
fn row() -> Row {
    let message = message();
    let snapshot = message.snapshot;
    let chosen = snapshot.selected_options.into_iter();
    Row {
        catalog_item: snapshot.catalog_item_id,
        product: snapshot.product_id,
        options: chosen
            .map(|one| (one.dimension_id, one.option_id))
            .collect(),
        card: Value::Null,
        ships: ships(),
    }
}

#[test]
fn a_row_is_of_its_message_whatever_order_its_options_have() {
    let input = edited(
        "snapshot.selectedOptions",
        json!([
            { "dimensionId": "b", "optionId": "2" },
            { "dimensionId": "a", "optionId": "1" },
        ]),
    );
    let message = Message::read(&input, &owner()).unwrap();
    let pair = |dimension: &str, option: &str| (dimension.to_owned(), option.to_owned());
    let of = |options: &[(String, String)]| Row {
        options: options.to_vec(),
        ..row()
    };
    let turned = of(&[pair(" b", "2"), pair("a", "1 ")]);
    assert!(turned.is_of(&message));
    // The draft keeps the row's order.
    let kept = json!([
        { "dimensionId": "b", "optionId": "2" },
        { "dimensionId": "a", "optionId": "1" },
    ]);
    assert_eq!(turned.selected(), kept);
    for other in [
        vec![],
        vec![pair("a", "1")],
        vec![pair("a", "1"), pair("b", "3")],
        vec![pair("a", "1"), pair("b", "2"), pair("b", "2")],
    ] {
        assert!(!of(&other).is_of(&message));
    }
}

#[test]
fn a_row_that_says_something_else_is_not_its_messages() {
    let message = message();
    assert!(row().is_of(&message));
    // Where the item is kept may be another place by now.
    let moved = Row {
        ships: ShipsFrom {
            name: "Shelf B".into(),
            code: "US-IL".into(),
            address: Value::Null,
        },
        ..row()
    };
    assert!(moved.is_of(&message));
    for other in [
        Row {
            catalog_item: "cat_2".into(),
            ..row()
        },
        Row {
            product: "cat_1::".into(),
            ..row()
        },
    ] {
        assert!(!other.is_of(&message), "{other:?}");
    }
}

#[test]
fn a_stored_rows_options_are_a_list_or_none() {
    assert_eq!(options(&Value::Null), Some(vec![]));
    assert_eq!(options(&json!({})), Some(vec![]));
    let one = json!([{ "dimensionId": "a", "optionId": "1", "label": "One" }]);
    assert_eq!(options(&one), Some(vec![("a".into(), "1".into())]));
    assert_eq!(options(&json!([{ "dimensionId": "a" }])), None);
}

fn history(events: &[(&str, Value)]) -> Vec<(String, Value)> {
    let named = |(kind, data): &(&str, Value)| (format!("identity.account.{kind}"), data.clone());
    events.iter().map(named).collect()
}

#[test]
fn identity_knows_a_seller_commercial_terms_does_not() {
    let account = |data: Value| ("created", data);
    let first =
        account(json!({ "accountId": "acc_1", "name": "Fixture", "accountType": "business" }));
    let window =
        json!({ "betaAccessStartedAt": AT, "foundersWindowEndsAt": "2027-02-22T10:00:00.000Z" });
    let known = seller(&history(&[
        first.clone(),
        ("founders-window-opened", window),
    ]));
    let known = known.unwrap().unwrap();
    assert_eq!(known.kind.as_deref(), Some("business"));
    assert_eq!(known.status.as_deref(), Some("active"));
    assert_eq!(known.founders.0.as_deref(), Some(AT));
    assert_eq!(
        known.founders.1.as_deref(),
        Some("2027-02-22T10:00:00.000Z")
    );

    let suspended = seller(&history(&[first.clone(), ("suspended", json!({}))]));
    assert_eq!(
        suspended.unwrap().unwrap().status.as_deref(),
        Some("suspended")
    );
    for unknown in [
        vec![],
        vec![account(
            json!({ "name": "Fixture", "accountType": "business" }),
        )],
        vec![account(json!({ "accountId": "acc_1", "accountType": "" }))],
    ] {
        assert!(seller(&history(&unknown)).unwrap().is_none());
    }
    let strange = history(&[first, ("renamed", json!({}))]);
    assert_eq!(seller(&strange).unwrap_err(), Refused::Failed);
}

#[test]
fn only_a_conflict_is_permanent() {
    let codes = [
        (
            Refused::Conflict,
            "inventory-draft-conflict:unexpected-failure",
            true,
        ),
        (
            Refused::Rejected,
            "inventory-draft-unavailable:listing-rejected",
            false,
        ),
        (
            Refused::Unmeasured,
            "inventory-draft-unavailable:shipping-measure-pending",
            false,
        ),
        (
            Refused::NotReady,
            "inventory-draft-unavailable:receipt-ledger-not-ready",
            false,
        ),
        (
            Refused::Failed,
            "inventory-draft-unavailable:unexpected-failure",
            false,
        ),
    ];
    for (refused, code, permanent) in codes {
        assert_eq!((refused.code(), refused.permanent()), (code, permanent));
    }
}

/// Whitespace aside, each statement is one the incumbent runs.
#[cfg(feature = "native-postgres")]
#[test]
fn each_statement_is_the_incumbents() {
    use crate::postgres::{
        DESCRIBED, ITEM, KEEP, LOCATION, MESSAGE_LOCK, MIGRATION, OWNED, READY, SUPPLIED,
    };
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let consumer = flat(include_str!("../../inventory-draft-consumer.ts"));
    for sql in [READY, MESSAGE_LOCK, KEEP] {
        assert!(consumer.contains(&flat(sql)), "{sql}");
    }
    let services = flat(include_str!("../../runtime.ts"));
    for sql in [LOCATION, ITEM, OWNED] {
        assert!(services.contains(&flat(sql)), "{sql}");
    }
    let queries = flat(include_str!("../../../read-model/queries.ts"));
    let columns = queries.split("const supplyProductColumnsSql = `").nth(1);
    let columns = columns.and_then(|rest| rest.split('`').next()).unwrap();
    assert!(flat(DESCRIBED).contains(columns));
    let supply = queries
        .split("export async function getInventoryItemSupply(")
        .nth(1);
    let supply = supply
        .and_then(|rest| rest.split("export async").next())
        .unwrap();
    let (columns, tables) = SUPPLIED.split_once("FROM").unwrap();
    for column in flat(columns).trim_start_matches("SELECT ").split(", ") {
        assert!(supply.contains(column), "{column}");
    }
    let joined = flat(tables);
    let (joined, keyed) = joined.split_once(" WHERE ").unwrap();
    assert!(supply.contains(joined), "{joined}");
    assert_eq!(keyed, "item.item_id = $1 AND item.account_id = $2");
    assert!(supply.contains("WHERE item.item_id = $1 ${accountCondition}"));
    assert!(supply.contains("\"AND item.account_id = $2\""));
    let schema = include_str!("../../../read-model/inventory-draft-receipt-schema.ts");
    assert!(schema.contains(&format!("\"{MIGRATION}\"")));
}

const ADDRESS_TS: &str =
    include_str!("../../../../../../../contracts/primitives/address-snapshot.ts");

/// The incumbent's text `address` was written from.
#[test]
fn an_address_is_normalized_by_the_incumbent_text() {
    let pins = [(
        ADDRESS_TS,
        "function normalizeRequiredText(",
        "export function addressSnapshotsEqual(",
        0x75ef_073d_a69d_9309,
    )];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin)| {
            let start = text.find(from).unwrap_or_else(|| panic!("{from}"));
            let end = text[start..].find(to).unwrap_or_else(|| panic!("{to}"));
            let hash = text[start..start + end]
                .bytes()
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from}: {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

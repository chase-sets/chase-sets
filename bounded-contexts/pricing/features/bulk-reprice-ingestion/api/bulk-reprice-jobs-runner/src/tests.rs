use crate::{
    policy::{LAUNCH, chunk},
    skus::{Found, mapped, normalized, product, resolve},
    wave::{Listing, Outcome, Row, Sent, Step, UNCONFIRMED, batch, money, plan},
};
use chase_sets_marketplace_listing_command_runner::{Decision, Price};
use serde_json::{Value, json};
use std::collections::HashMap;

const RUNTIME_TS: &str = include_str!("../../runtime.ts");
const OUTCOMES_TS: &str = include_str!("../../wave-outcomes.ts");
const CSV_TS: &str = include_str!("../../../domain/csv.ts");
const POLICY_TS: &str = include_str!("../../../domain/policy.ts");
const QUERIES_TS: &str = include_str!("../../../read-model/queries.ts");
const JOBS_TS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
const SKUS_TS: &str = include_str!(
    "../../../../../../inventory/features/import-batches/read-model/account-sku-mappings.ts"
);

/// A row for a listing, as `validateRow` leaves a good one.
fn row(number: i32, changes: Value) -> Row {
    let mut stored = json!({
        "rowNumber": number,
        "sellerSku": null,
        "listingId": "lst_1",
        "newPriceAmount": "12.5",
        "validationErrors": [],
    });
    let changes = changes.as_object().unwrap().clone();
    stored.as_object_mut().unwrap().extend(changes);
    Row::read(&stored).unwrap()
}

fn by_sku(number: i32, sku: &str) -> Row {
    row(number, json!({ "listingId": null, "sellerSku": sku }))
}

fn listing(id: &str, item: Option<&str>) -> Listing {
    Listing {
        id: id.into(),
        item: item.map(str::to_owned),
        amount: "10.00".into(),
        currency: Some("USD".into()),
        status: "active".into(),
    }
}

fn items(ids: &[&str]) -> Found {
    Found::Items(ids.iter().map(|id| (*id).to_owned()).collect())
}

fn planned(rows: &[Row], skus: &[(&str, Found)], listings: &[Listing]) -> Vec<Step> {
    planned_again(rows, &[], skus, listings)
}

/// The same where some rows were sent to a listing before.
fn planned_again(
    rows: &[Row],
    sent: &[(i32, &str)],
    skus: &[(&str, Found)],
    listings: &[Listing],
) -> Vec<Step> {
    let rows: Vec<_> = rows.iter().collect();
    let sent = sent.iter().map(|(number, listing)| {
        let (listing, previous) = ((*listing).to_owned(), Some("9.00".to_owned()));
        (*number, Sent { listing, previous })
    });
    let skus = skus
        .iter()
        .map(|(sku, found)| ((*sku).to_owned(), found.clone()));
    plan("job_1", &rows, &sent.collect(), &skus.collect(), listings).unwrap()
}

/// What each step says of its row, and nothing for one that Marketplace is asked of.
fn told(steps: &[Step]) -> Vec<Option<&str>> {
    let told = steps.iter().map(|step| match step {
        Step::Told(outcome) => {
            assert_eq!(outcome.outcome, "failed");
            outcome.message.as_deref()
        }
        Step::Ask(_) => None,
    });
    told.collect()
}

#[test]
fn a_row_asks_for_its_price_under_a_key_of_its_own() {
    let steps = planned(&[row(2, json!({}))], &[], &[listing("lst_1", None)]);
    let [Step::Ask(ask)] = steps.as_slice() else {
        panic!("{steps:?}");
    };
    assert_eq!(
        ask.price,
        Price {
            listing: "lst_1".into(),
            amount: "12.50".into(),
            currency: "USD".into(),
        }
    );
    assert_eq!(
        ask.key.as_str(),
        "bri_row_683dc7ea0e3f0cad1cf01c8fbd66dd78c43b2f31054ec657"
    );
    let given = ask.end(Decision::Succeeded {
        no_op: false,
        version: 4,
    });
    assert_eq!(
        given,
        Outcome {
            number: 2,
            sku: None,
            listing: Some("lst_1".into()),
            requested: Some("12.50".into()),
            resolved: Some("lst_1".into()),
            previous: Some("10.00".into()),
            outcome: "applied",
            message: None,
        }
    );
}

#[test]
fn a_wave_has_a_batch_of_its_own() {
    let (first, second) = (batch("job_1", 0), batch("job_1", 1));
    assert_ne!(first, second);
    assert_ne!(first, batch("job_2", 0));
    assert!(first.as_str().starts_with("bri_wave_") && first.as_str().len() == 57);
}

#[test]
fn a_decision_becomes_the_rows_outcome() {
    let steps = planned(&[row(2, json!({}))], &[], &[listing("lst_1", None)]);
    let Step::Ask(ask) = &steps[0] else {
        panic!("{steps:?}");
    };
    let said = |decision| {
        let end = ask.end(decision);
        assert_eq!(end.resolved.as_deref(), Some("lst_1"));
        assert_eq!(end.previous.as_deref(), Some("10.00"));
        (end.outcome, end.message)
    };
    let unchanged = Decision::Succeeded {
        no_op: true,
        version: 3,
    };
    assert_eq!(said(unchanged), ("unchanged", None));
    let refused = Decision::Refused("No.".into());
    assert_eq!(said(refused), ("failed", Some("No.".into())));
    let conflict = Decision::Conflict("Changed.".into());
    assert_eq!(said(conflict), ("failed", Some("Changed.".into())));
    let unknown = ("unconfirmed", Some(UNCONFIRMED.into()));
    assert_eq!(said(Decision::Unknown), unknown);
}

#[test]
fn a_row_without_a_result_gets_one_when_its_job_ends() {
    let said = |row: &Row, unsent| {
        let end = Outcome::unresolved(row, unsent);
        assert_eq!((end.resolved, end.previous), (None, None));
        (end.outcome, end.requested, end.message.unwrap())
    };
    let asked = || Some("12.50".to_owned());
    let open = row(2, json!({}));
    assert_eq!(
        said(&open, None),
        ("unconfirmed", asked(), UNCONFIRMED.into())
    );
    assert_eq!(
        said(&open, Some("Not sent.")),
        ("failed", asked(), "Not sent.".into())
    );
    let refused = json!({ "newPriceAmount": "1.234", "validationErrors": ["One.", "Two."] });
    for unsent in [None, Some("Not sent.")] {
        let end = said(&row(3, refused.clone()), unsent);
        assert_eq!(end, ("failed", None, "One. Two.".into()));
    }
}

#[test]
fn a_row_that_was_refused_when_it_was_parsed_says_so_again() {
    let errors = json!({ "newPriceAmount": "1.234", "validationErrors": ["One.", "Two."] });
    let good = json!({ "newPriceAmount": "3", "validationErrors": ["Three."] });
    let rows = [row(2, errors), row(3, good)];
    assert_eq!((rows[0].named(), rows[0].sought()), (None, None));
    let steps = planned(&rows, &[], &[listing("lst_1", None)]);
    assert_eq!(told(&steps), [Some("One. Two."), Some("Three.")]);
    let requested = steps.iter().map(|step| match step {
        Step::Told(outcome) => outcome.requested.as_deref(),
        Step::Ask(_) => panic!("{step:?}"),
    });
    assert_eq!(requested.collect::<Vec<_>>(), [None, Some("3.00")]);
}

#[test]
fn a_row_that_finds_no_listing_is_refused() {
    let rows = [
        row(2, json!({ "listingId": "lst_9" })),
        by_sku(3, "missing"),
        by_sku(4, "twice"),
        by_sku(5, "unmapped"),
        by_sku(6, "unlisted"),
        by_sku(7, "unheard"),
        row(8, json!({ "listingId": null })),
    ];
    let skus = [
        ("missing", Found::Missing),
        ("twice", Found::Ambiguous),
        ("unmapped", Found::Unmapped),
        ("unlisted", items(&["inv_9"])),
    ];
    let steps = planned(&rows, &skus, &[listing("lst_1", Some("inv_1"))]);
    assert_eq!(
        told(&steps),
        [
            Some("Listing 'lst_9' was not found for this account."),
            Some("Seller SKU 'missing' is not registered for this account."),
            Some("Seller SKU 'twice' maps to more than one item for this account."),
            Some("Seller SKU 'unmapped' is registered but has no matching inventory item."),
            Some("Seller SKU 'unlisted' has no active listing to reprice."),
            Some("Seller SKU 'unheard' could not be resolved."),
            Some("Row could not be resolved to a listing."),
        ]
    );
}

#[test]
fn a_listing_that_cannot_take_a_price_is_refused() {
    let named = |number, id: &str| row(number, json!({ "listingId": id }));
    let rows = [
        named(2, "lst_paused"),
        named(3, "lst_bare"),
        named(4, "lst_blank"),
        named(5, "lst_draft"),
        named(6, "lst_draft"),
        by_sku(7, "sku"),
    ];
    let with = |id: &str, status: &str, currency: Option<&str>| Listing {
        status: status.into(),
        currency: currency.map(str::to_owned),
        ..listing(id, (id == "lst_draft").then_some("inv_1"))
    };
    let listings = [
        with("lst_paused", "paused", Some("USD")),
        with("lst_bare", "active", None),
        with("lst_blank", "active", Some("")),
        with("lst_draft", "draft", Some("USD")),
    ];
    let steps = planned(&rows, &[("sku", items(&["inv_1"]))], &listings);
    let again =
        "Listing 'lst_draft' already has a price update from an earlier row in this upload.";
    assert_eq!(
        told(&steps),
        [
            Some("Listing 'lst_paused' is 'paused' and not eligible for repricing."),
            Some("Listing 'lst_bare' has an incomplete price and needs seller-authored currency."),
            Some("Listing 'lst_blank' has an incomplete price and needs seller-authored currency."),
            None,
            Some(again),
            Some(again),
        ]
    );
    let Step::Told(outcome) = &steps[5] else {
        panic!("{steps:?}");
    };
    assert_eq!(
        outcome.stored(),
        json!({
            "row_number": 7, "seller_sku": "sku", "listing_id": null,
            "requested_price_amount": "12.50", "resolved_listing_id": "lst_draft",
            "previous_price_amount": "10.00", "outcome": "failed", "error_message": again,
        })
    );
}

#[test]
fn a_row_that_names_a_listing_goes_by_that_alone() {
    let both = row(2, json!({ "sellerSku": "sku" }));
    assert_eq!((both.named(), both.sought()), (Some("lst_1"), None));
    let listings = [listing("lst_1", None), listing("lst_2", Some("inv_1"))];
    let steps = planned(&[both], &[("sku", items(&["inv_1"]))], &listings);
    assert!(matches!(&steps[0], Step::Ask(ask) if ask.price.listing == "lst_1"));
}

#[test]
fn a_sku_is_for_the_one_listing_that_can_be_repriced() {
    let with = |id: &str, item: &str, status: &str| Listing {
        status: status.into(),
        ..listing(id, Some(item))
    };
    let listings = [
        with("lst_1", "inv_1", "withdrawn"),
        with("lst_2", "inv_1", "draft"),
        with("lst_3", "inv_2", "active"),
        with("lst_4", "inv_3", "withdrawn"),
        with("lst_5", "inv_3", "paused"),
        with("lst_6", "inv_3", "sold"),
        with("lst_7", "inv_4", "withdrawn"),
        with("lst_8", "inv_4", "withdrawn"),
    ];
    let said = |of: &[&str]| {
        let steps = planned(&[by_sku(2, "sku")], &[("sku", items(of))], &listings);
        match &steps[0] {
            Step::Told(outcome) => outcome.message.clone().unwrap(),
            Step::Ask(ask) => ask.price.listing.clone(),
        }
    };
    assert_eq!(said(&["inv_1"]), "lst_2");
    assert_eq!(said(&["inv_3", "inv_2"]), "lst_3");
    assert_eq!(
        said(&["inv_2", "inv_1"]),
        "Seller SKU 'sku' has 2 listings you can reprice. Use the listing ID instead: lst_2, lst_3."
    );
    assert_eq!(
        said(&["inv_3"]),
        "Listing 'lst_5' is 'paused' and not eligible for repricing."
    );
    assert_eq!(
        said(&["inv_4"]),
        "Listing 'lst_8' is 'withdrawn' and not eligible for repricing."
    );
    assert_eq!(
        said(&["inv_5"]),
        "Seller SKU 'sku' has no active listing to reprice."
    );
}

#[test]
fn a_price_that_was_sent_goes_to_the_same_listing_again() {
    let paused = Listing {
        status: "paused".into(),
        ..listing("lst_1", None)
    };
    let bare = Listing {
        currency: None,
        ..listing("lst_3", None)
    };
    let listings = [paused, listing("lst_2", Some("inv_1")), bare];
    let named = |number, id: &str| row(number, json!({ "listingId": id }));
    let rows = [
        by_sku(2, "sku"),
        named(3, "lst_1"),
        named(4, "lst_1"),
        named(5, "lst_3"),
        named(6, "lst_9"),
    ];
    let sent = [(2, "lst_1"), (4, "lst_1"), (5, "lst_3"), (6, "lst_9")];
    let steps = planned_again(&rows, &sent, &[("sku", items(&["inv_1"]))], &listings);
    let Step::Ask(ask) = &steps[0] else {
        panic!("{steps:?}");
    };
    assert_eq!(ask.price.listing, "lst_1");
    // Its key is the one it had then.
    let first = planned(&[named(2, "lst_1")], &[], &[listing("lst_1", None)]);
    assert!(matches!(&first[0], Step::Ask(first) if first.key == ask.key));
    let given = ask.end(Decision::Succeeded {
        no_op: true,
        version: 3,
    });
    assert_eq!(given.previous.as_deref(), Some("9.00"));
    // What it conflicts with may have given the price.
    let conflict = ask.end(Decision::Conflict("Changed.".into()));
    assert_eq!(conflict.outcome, "unconfirmed");
    assert_eq!(conflict.message.as_deref(), Some(UNCONFIRMED));
    let refused = ask.end(Decision::Refused("No.".into()));
    assert_eq!(refused.outcome, "failed");
    // A row that was not sent is refused as ever, and one that cannot be sent again is not.
    let said = steps[1..].iter().map(|step| match step {
        Step::Told(outcome) => (outcome.outcome, outcome.resolved.as_deref()),
        Step::Ask(_) => panic!("{step:?}"),
    });
    assert_eq!(
        said.collect::<Vec<_>>(),
        [
            ("failed", Some("lst_1")),
            ("unconfirmed", None),
            ("unconfirmed", None),
            ("unconfirmed", None),
        ]
    );
}

#[test]
fn a_row_of_another_shape_is_not_read() {
    let good = json!({ "rowNumber": 2, "validationErrors": [] });
    assert!(Row::read(&good).is_some());
    for (name, value) in [
        ("rowNumber", json!("2")),
        ("rowNumber", json!(3_000_000_000_i64)),
        ("sellerSku", json!(4)),
        ("listingId", json!([])),
        ("newPriceAmount", json!(1.5)),
        ("validationErrors", json!(null)),
        ("validationErrors", json!([1])),
    ] {
        let mut stored = good.clone();
        stored[name] = value;
        assert_eq!(Row::read(&stored), None, "{name}");
    }
    // Such a price was refused before it was stored.
    let odd = row(2, json!({ "newPriceAmount": "12.345" }));
    let (sent, skus) = (HashMap::new(), HashMap::new());
    assert_eq!(plan("job_1", &[&odd], &sent, &skus, &[]), None);
}

#[test]
fn a_sku_stands_for_the_items_of_its_one_product() {
    let options = json!([{ "dimensionId": "dim_1", "optionId": "opt_1" }]);
    let plain = || mapped("cat_1".into(), Some(json!([])));
    let mappings = HashMap::from([
        ("one".to_owned(), vec![plain()]),
        (
            "option".to_owned(),
            vec![mapped("cat_1".into(), Some(options.clone()))],
        ),
        (
            "odd".to_owned(),
            vec![mapped("cat_1".into(), Some(json!({})))],
        ),
        ("two".to_owned(), vec![plain(), plain()]),
        (
            "none".to_owned(),
            vec![mapped("cat_2".into(), Some(json!([])))],
        ),
    ]);
    let stock = [
        (product("cat_1".into(), None), "inv_1".to_owned()),
        (product("cat_1".into(), Some(json!([]))), "inv_2".to_owned()),
        (product("cat_1".into(), Some(options)), "inv_3".to_owned()),
    ];
    let skus = [" ONE ", "option", "odd", "two", "none", "unknown", "  "];
    let found = resolve(&skus, &mappings, stock);
    let expected = [
        items(&["inv_1", "inv_2"]),
        items(&["inv_3"]),
        items(&["inv_1", "inv_2"]),
        Found::Ambiguous,
        Found::Unmapped,
        Found::Missing,
        Found::Missing,
    ];
    for (sku, expected) in skus.iter().zip(expected) {
        assert_eq!(found[*sku], expected, "{sku}");
    }
    assert_eq!(normalized("\u{feff}Ab-C\u{a0}"), "ab-c");
}

#[test]
fn an_amount_is_read_as_money() {
    for (text, amount) in [
        ("12.5", Some("12.50")),
        (" 007 ", Some("7.00")),
        ("0", Some("0.00")),
        ("9999999999.99", Some("9999999999.99")),
        ("10000000000", None),
        ("1.234", None),
        ("1.", None),
        (".5", None),
        ("-1", None),
        ("1e3", None),
        ("", None),
    ] {
        assert_eq!(money(text).as_deref(), amount, "{text}");
    }
}

#[test]
fn a_policy_says_how_many_rows_make_a_wave() {
    let policy = |changes: Value| {
        let mut policy = json!({
            "enabled": true, "yieldIntervalMs": 50, "maxActiveJobsPerAccount": 1,
            "maxRowsPerUpload": 250_000, "chunkSize": 200,
            "createJobRateLimitMax": 10, "createJobRateLimitWindowMs": 60_000,
        });
        let changes = changes.as_object().unwrap().clone();
        policy.as_object_mut().unwrap().extend(changes);
        policy
    };
    assert_eq!(chunk(&policy(json!({}))), Some(LAUNCH));
    for (changes, size) in [
        // A job that was let in is finished.
        (json!({ "enabled": false, "chunkSize": 7 }), Some(7)),
        (json!({ "chunkSize": "30" }), Some(30)),
        (
            json!({ "createJobRateLimitMax": null, "createJobRateLimitWindowMs": null }),
            Some(LAUNCH),
        ),
        (json!({ "chunkSize": 0 }), None),
        (json!({ "chunkSize": 501 }), None),
        (json!({ "chunkSize": 1.5 }), None),
        (json!({ "chunkSize": null }), None),
        (json!({ "enabled": "yes" }), None),
        (json!({ "maxActiveJobsPerAccount": 2 }), None),
        (json!({ "yieldIntervalMs": -1 }), None),
    ] {
        assert_eq!(chunk(&policy(changes.clone())), size, "{changes}");
    }
}

#[cfg(feature = "native-postgres")]
mod lane {
    use super::*;
    use crate::postgres::{
        BulkReprices, CANCELLED_BY_ACCOUNT, CANCELLED_BY_SELLER, CANCELLED_ROW, EARLIER, ENDED,
        ITEMS, LISTINGS, MAPPINGS, Reached, STOPPED_ROW, STORE, UNCONFIRMED_ERROR,
    };
    use chase_sets_projection_runner::postgres::lane::{DurableJobStatus, Lane, Record};

    fn job(attempt: i32, progress: Value) -> Record {
        Record {
            id: "job_1".into(),
            kind: "bulk-reprice".into(),
            status: DurableJobStatus::Running,
            payload: json!({}),
            progress,
            result: None,
            error_message: None,
            event_context: None,
            attempt,
            created_at: "2030-01-15T10:00:00.000Z".into(),
            started_at: None,
            completed_at: None,
            updated_at: "2030-01-15T10:00:00.000Z".into(),
        }
    }

    #[test]
    fn only_the_attempt_that_got_there_goes_on_from_it() {
        let place = |attempt, progress: &Value| {
            let reached = Reached::saved(&job(attempt, progress.clone()));
            assert_eq!((reached.asked, reached.wave), (reached.row, reached.row));
            assert_eq!(reached.known, []);
            reached.row
        };
        let mut reached = Reached::saved(&job(2, json!({ "phase": "queued" })));
        assert_eq!(reached.row, 0);
        reached.row = 250;
        let saved = reached.save(json!({ "phase": "processing" }));
        assert_eq!(place(2, &saved), 250);
        assert_eq!(place(3, &saved), 0);
        for (name, value) in [
            ("row", json!(-1)),
            ("first", json!(null)),
            ("returned", json!(null)),
        ] {
            let mut odd = saved.clone();
            odd["reached"][name] = value;
            assert_eq!(place(2, &odd), 0, "{name}");
        }
    }

    /// Of an attempt after another nobody knows which rows that one asked for.
    #[test]
    fn only_the_first_claim_knows_what_was_never_asked_for() {
        let unsent = |job: &Record| Reached::saved(job).unsent(7, "Not sent.");
        let mut first = job(1, json!({}));
        first.started_at = Some(first.updated_at.clone());
        assert_eq!(unsent(&first), Some((7, "Not sent.")));
        // Parked and claimed again, it is no longer the claim that started the job.
        let mut parked = job(1, Reached::saved(&first).save(json!({})));
        parked.started_at = Some("2030-01-15T09:59:00.000Z".into());
        assert_eq!(unsent(&parked), Some((7, "Not sent.")));
        parked.attempt = 2;
        assert_eq!(unsent(&parked), None);
        parked.progress = json!({});
        assert_eq!(unsent(&parked), None);
    }

    /// While every attempt gave the job back, nobody died with a price under way.
    #[test]
    fn an_attempt_counts_as_given_back_after_others_that_were() {
        let gives = |job: &Record| {
            let reached = Reached::saved(job);
            reached.give_back(job.progress.clone())["returnedAttempts"].clone()
        };
        assert_eq!(gives(&job(1, json!({ "phase": "queued" }))), json!(1));
        assert_eq!(gives(&job(3, json!({ "returnedAttempts": 2 }))), json!(3));
        assert_eq!(
            gives(&job(3, json!({ "returnedAttempts": 1 }))),
            Value::Null
        );
        // What it began with is kept beside a wave's progress, but not for the next.
        let second = Reached::saved(&job(2, json!({ "returnedAttempts": 1 })));
        let saved = second.save(json!({ "phase": "processing" }));
        assert_eq!(gives(&job(2, saved.clone())), json!(2));
        assert_eq!(gives(&job(3, saved)), Value::Null);
    }

    #[test]
    fn a_reader_is_not_told_where_a_job_goes_on() {
        let progress = json!({ "phase": "processing", "completed": 4, "total": 9, "message": "." });
        let saved = Reached::saved(&job(1, json!({}))).save(progress.clone());
        let job = job(1, saved);
        let told = (BulkReprices::JOBS.snapshot)(&job);
        assert_eq!(told["progress"], progress);
        assert_eq!(
            BulkReprices.failed(&job, "No."),
            json!({ "phase": "failed", "completed": 4, "total": 9, "message": "No." })
        );
    }

    /// Whether the incumbent's text has this, whatever its white space.
    fn has(text: &str, part: &str) -> bool {
        let plain = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        plain(text).contains(&plain(part))
    }

    #[test]
    fn the_statements_and_words_are_the_incumbents() {
        let conflict = &STORE[STORE.find("ON CONFLICT").unwrap()..];
        assert!(has(QUERIES_TS, conflict));
        let from = |sql: &'static str| &sql[sql.find("FROM").unwrap()..];
        assert!(has(SKUS_TS, from(MAPPINGS)));
        assert!(has(SKUS_TS, from(ITEMS)));
        assert!(has(RUNTIME_TS, from(LISTINGS)));
        assert!(has(RUNTIME_TS, ENDED));
        assert!(has(
            QUERIES_TS,
            EARLIER.split(" AND row_number").next().unwrap()
        ));
        for words in [
            BulkReprices::FAILED,
            CANCELLED_BY_ACCOUNT,
            CANCELLED_BY_SELLER,
            CANCELLED_ROW,
            STOPPED_ROW,
            UNCONFIRMED_ERROR,
        ] {
            assert!(RUNTIME_TS.contains(&format!("\"{words}\"")), "{words}");
        }
        assert!(OUTCOMES_TS.contains(&format!("\"{UNCONFIRMED}\"")));
    }
}

/// What the crate mirrors. A change of it needs a look at the crate before its pin.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            RUNTIME_TS,
            "function bulkRepriceDigest(",
            "\n}\n",
            0x9e4d_5217_884c_b6ed,
        ),
        (
            RUNTIME_TS,
            "/** One target attempt per job row",
            "\n/**\n * The Marketplace port",
            0x492f_12c6_bcfe_0a2a,
        ),
        (
            RUNTIME_TS,
            "export type BulkRepriceJobPayload",
            "\nfunction isActiveJobUniqueConflict(",
            0xd397_19f2_7e01_b72b,
        ),
        (
            RUNTIME_TS,
            "function isEligibleListingStatus(",
            "\nexport type BulkRepriceIngestionServices",
            0x1bde_0f04_5f03_9a35,
        ),
        (
            RUNTIME_TS,
            "  const jobStoreOn = ",
            "\n  const jobStore = ",
            0xd589_aa67_7287_6247,
        ),
        (
            RUNTIME_TS,
            "  async function loadInputRows(",
            "\n  const enqueueJob:",
            0x0ad5_802c_31e9_0d57,
        ),
        (
            RUNTIME_TS,
            "  const cancelJob:",
            "\n  };\n",
            0x715f_4f48_6abb_4de8,
        ),
        (
            RUNTIME_TS,
            "  const processNextBulkRepriceJob:",
            "\n  };\n",
            0x237f_dee5_2752_9e6a,
        ),
        (
            RUNTIME_TS,
            "async function processBulkRepriceWave(",
            "\n}\n",
            0x6204_c095_26df_e193,
        ),
        (
            OUTCOMES_TS,
            "export async function applyBulkRepriceWaveUpdates(",
            "\n}\n",
            0xffa9_b62e_ee4f_5263,
        ),
        (
            OUTCOMES_TS,
            "export function bulkRepriceRowDecision(",
            "\n}\n",
            0xea54_d010_8ae7_c3f5,
        ),
        (
            OUTCOMES_TS,
            "export function storableMoneyOrNull(",
            "\n}\n",
            0x24ab_2bc7_0ed0_bd20,
        ),
        (
            OUTCOMES_TS,
            "export function unresolvedBulkRepriceRow(",
            "\n}\n",
            0xcf57_4a85_1a4b_80e6,
        ),
        (
            CSV_TS,
            "export type BulkRepriceInputRow",
            "}>;\n",
            0xc1c1_ba56_ebac_c151,
        ),
        (
            CSV_TS,
            "function validateRow(",
            "\n}\n",
            0xf53a_b5f6_d235_c9c1,
        ),
        (POLICY_TS, "export ", "\n});\n", 0x7403_842d_5e04_de36),
        (
            QUERIES_TS,
            "export async function upsertBulkRepriceRows(",
            "\n}\n",
            0xf5e8_b860_ddca_8b47,
        ),
        (
            QUERIES_TS,
            "export async function listSettledBulkRepriceRowNumbers(",
            "\n}\n",
            0x59cd_7757_b5ce_b438,
        ),
        (
            QUERIES_TS,
            "export async function loadEarlierBulkRepriceRows(",
            "\n}\n",
            0xf9b5_c49b_c2cd_4f37,
        ),
        (
            QUERIES_TS,
            "export async function summarizeBulkRepriceRowOutcomes(",
            "\n}\n",
            0xcdd3_efde_98c6_36ee,
        ),
        (
            SKUS_TS,
            "export function normalizeInventoryImportSellerSku(",
            "\n}\n",
            0x773b_0062_c792_3172,
        ),
        (
            SKUS_TS,
            "function normalizeMapping(",
            "\n}\n",
            0x28fc_734d_ed63_e1b7,
        ),
        (
            SKUS_TS,
            "function accountSkuItemTargetKey(",
            "\n}\n",
            0xb9fc_d305_f0ef_427b,
        ),
        (
            SKUS_TS,
            "export async function resolveAccountSellerSkusToInventoryItems(",
            "\n}\n",
            0x1604_d7cd_f0b1_5fa0,
        ),
        (
            JOBS_TS,
            "export function createBulkRepriceIngestionJobRunners(",
            "\n}\n",
            0x4b54_dbd6_331a_f36c,
        ),
    ];
    for (source, from, to, pin) in pins {
        let source = source.replace('\r', "");
        let text = &source[source.find(from).expect(from)..];
        let text = &text[..text.find(to).expect(from)];
        let hash = text.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        });
        assert_eq!(hash, pin, "{from}");
    }
}

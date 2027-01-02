//! What a job asks for and what it says of itself.
use crate::{
    job::{self, Outcome, Scope, Told, latest, progress},
    profile::{Stored, chosen, importing, snapshotted},
    sync,
    target::targets,
};
use chase_sets_catalog_bulk_review_jobs_runner::{
    job::Served,
    promotion::profile::{Row, Version},
};
use serde_json::{Value, json};

fn scope(of: Value) -> Scope {
    Scope::read(&of)
}

fn stored(key: &str, version: &str, place: i64, change: impl Fn(&mut Row)) -> Stored {
    let mut row = Row {
        provider: "scryfall".into(),
        key: key.into(),
        version: version.into(),
        unit: format!("scryfall:mtg:{key}"),
        lifecycle: "active".into(),
        is_active: true,
        profile: json!({ "status": "active", "capabilities": ["source-observation-import"] }),
        ..Row::default()
    };
    change(&mut row);
    Stored {
        version: Version::read(row).unwrap(),
        contract: Value::Null,
        place,
    }
}

#[test]
fn a_scope_keeps_what_is_said_of_it() {
    let said = json!({
        "setName": " Time Spiral ", "provider": " Scryfall", "language": " ", "setId": 5, "other": "x",
        "productId": "p",
    });
    let kept = json!({ "provider": "Scryfall", "setName": "Time Spiral", "productId": "p" });
    assert_eq!(scope(said.clone()).value().to_string(), kept.to_string());
    let mut sealed = said;
    sealed["execution"] = "extension-sealed-products".into();
    assert_eq!(scope(sealed).of("setName"), Some(" Time Spiral "));
    assert!(scope(json!({ "provider": " TCGplayer " })).is_tcgplayer());
    assert_eq!(scope(Value::Null), Scope::default());
}

#[test]
fn the_latest_outcome_of_a_set_counts_in_the_place_of_its_first() {
    let of = |id: &str, status: &'static str, observed: usize| {
        let outcome = Outcome {
            status,
            observed,
            reason: None,
        };
        outcome.value(["scryfall", "en", id], None)
    };
    let held = [
        of("set:a", "failed", 0),
        of("set:b", "imported", 2),
        of("set:a", "imported", 3),
        of("set:c", "failed", 0),
        of("set:d", "skipped", 0),
    ];
    let left = latest(Some(&json!({ "outcomes": held })));
    assert_eq!(
        left,
        [&held[2], &held[1], &held[3], &held[4]].map(Clone::clone)
    );
    let mut result = job::result(6, &left);
    assert_eq!(result["outcomes"].take(), Value::from(left));
    let counts = json!({
        "requested": 6, "imported": 2, "observed": 5, "reapplied": 0, "skipped": 1, "failed": 1,
        "outcomes": null,
    });
    assert_eq!(result.to_string(), counts.to_string());
    assert_eq!(latest(None), Vec::<Value>::new());
    assert_eq!(latest(Some(&Value::Null)), Vec::<Value>::new());
}

#[test]
fn a_reapply_counts_its_units_after_what_it_carries() {
    let of = |id: &str, status: &str| job::reapplied(["tcgdex", "en", id], status, None);
    let told = json!({
        "providerKey": "tcgdex", "languageCode": "en", "expansionId": "a", "status": "reapplied",
        "observed": 0, "reapplied": 1, "reason": null,
    });
    assert_eq!(of("a", "reapplied").to_string(), told.to_string());
    assert_eq!(of("a", "skipped")["reapplied"], 0);

    let unit = |id: &str, ended: bool, outcome: Option<Value>| Served {
        id: id.into(),
        ended,
        outcome,
    };
    let units = |last: bool| {
        vec![
            unit("b", true, Some(of("b", "reapplied"))),
            unit("c", last, last.then(|| of("c", "failed"))),
        ]
    };
    let before = json!({ "outcomes": [of("a", "skipped"), of("b", "failed")] });
    let count = |total: u64, last: bool| {
        let (progress, result, is_over) =
            job::counted(&json!({ "total": total }), Some(&before), units(last));
        let outcomes = result["outcomes"].as_array().unwrap().iter();
        let ids: Vec<_> = outcomes
            .map(|one| one["expansionId"].as_str().unwrap())
            .collect();
        (
            ids.concat(),
            progress.to_string(),
            result["requested"].clone(),
            is_over,
        )
    };
    let progress = |done: usize, total: usize, last: &str, phase: &str| {
        progress((done, total), None, Some(last), phase).to_string()
    };
    assert_eq!(
        count(0, false),
        (
            "ab".into(),
            progress(2, 3, "reapplied", "processing"),
            3.into(),
            false
        )
    );
    assert_eq!(
        count(3, true),
        (
            "abc".into(),
            progress(3, 3, "failed", "completed"),
            3.into(),
            true
        )
    );
    // One that was asked for more than it has units for stays open.
    assert_eq!(
        count(5, true),
        (
            "abc".into(),
            progress(3, 5, "failed", "processing"),
            5.into(),
            false
        )
    );
    let (_, _, is_over) = job::counted(&Value::Null, None, Vec::new());
    assert!(!is_over);
}

#[test]
fn a_reapply_says_by_which_version_it_goes() {
    let of = |mode: Value| {
        let payload = json!({ "reapplyProfileMode": mode });
        job::mode(&payload).map(str::to_owned)
    };
    for mode in ["current-active-profile", "original-source-profile"] {
        assert_eq!(of(mode.into()), Some(mode.into()));
    }
    for other in [Value::Null, "".into(), "another".into(), 1.into()] {
        assert_eq!(of(other), None);
    }
    let words = "Source Observation reapply job job_1 is missing reapply profile mode.";
    assert_eq!(job::modeless("job_1"), words);
}

#[test]
fn a_version_that_imports_nothing_can_still_be_reapplied() {
    let versions = [
        stored("card", "1", 1, |row| {
            row.profile["capabilities"] = json!([])
        }),
        stored("card", "2", 2, |_| ()),
    ];
    let snapshot =
        json!({ "providerKey": "scryfall", "profileKey": "card", "profileVersion": "1" });
    let found = snapshotted(&versions, &snapshot).unwrap();
    assert_eq!(found.version.version, "1");
    assert_eq!(importing(&versions).unwrap().version.version, "2");
    assert!(importing(&versions[..1]).is_none());
}

#[test]
fn a_job_is_told_with_the_state_an_operator_sees() {
    let says = |action: &str, status, phase: &str, failed: Option<u64>, message| {
        let (progress, result) = (json!({ "phase": phase }), json!({ "failed": failed }));
        let told = Told {
            status,
            progress: &progress,
            result: Some(&result),
            message,
        };
        let told = job::snapshot("j", &json!({ "action": action }), &told);
        (
            told["operatorStatus"].as_str().unwrap().to_owned(),
            told["result"].is_null(),
        )
    };
    let of = |status, phase: &str, failed, message| says("import", status, phase, failed, message);
    // Of a job with units these are claimed, and never the job.
    for (status, phase, operator) in [
        ("queued", "queued", "queued"),
        ("running", "queued", "stale"),
        ("running", "processing", "stale"),
        ("completed", "completed", "completed"),
    ] {
        assert_eq!(says("reapply", status, phase, None, None).0, operator);
    }
    let cancelled = Some("Operator cancelled provider import job.");
    for (told, operator, has_none) in [
        (of("failed", "failed", None, cancelled), "cancelled", false),
        (of("failed", "failed", None, Some("x")), "failed", false),
        (
            of("completed", "completed", Some(0), None),
            "completed",
            false,
        ),
        (
            of("completed", "completed", Some(1), None),
            "partial",
            false,
        ),
        (of("running", "completed", Some(1), None), "partial", true),
        (of("queued", "failed", None, None), "failed", true),
        (of("running", "processing", None, None), "running", true),
        (of("queued", "queued", None, None), "queued", true),
        (of("queued", "processing", None, None), "stale", true),
    ] {
        assert_eq!(told, (operator.to_owned(), has_none));
    }

    let begun = progress((0, 1), Some("Time Spiral"), None, "processing");
    let payload = json!({
        "action": "import", "syncRunId": "run", "reapplyProfileMode": "another",
        "scope": { "provider": " scryfall ", "language": "" },
    });
    let told = Told {
        status: "running",
        progress: &begun,
        result: None,
        message: None,
    };
    let told = Value::from(job::snapshot("j", &payload, &told));
    assert_eq!(told["scope"], json!({ "provider": "scryfall" }));
    assert_eq!(told["reapplyProfileMode"], Value::Null);
    let units = |told: &Value| told["consistency"]["workUnitClaimPolicy"].clone();
    assert_eq!(units(&told), "leased-job-turns");
    let mut stopped = begun.clone();
    stopped["phase"] = "failed".into();
    assert_eq!(job::stopped(&begun), stopped);
    assert_eq!(job::stopped(&Value::Null), Value::Null);
}

#[test]
fn a_job_goes_by_the_version_it_was_queued_with() {
    let retired = |row: &mut Row| {
        row.lifecycle = "retired".into();
        row.is_active = false;
    };
    let versions = [
        stored("card", "2", 1, |_| ()),
        stored("card", "1", 2, retired),
    ];
    let of = |change: &dyn Fn(&mut Value)| {
        let mut snapshot = json!({
            "providerKey": "scryfall", "profileKey": "card", "profileVersion": "1",
            "ingestionUnitKey": "scryfall:mtg:card",
        });
        change(&mut snapshot);
        let found = chosen(&versions, &Scope::default(), Some(&snapshot));
        found.map(|found| found.version.version.clone())
    };
    assert_eq!(of(&|_| ()), Ok("1".into()));
    assert_eq!(of(&|of| of["ingestionUnitKey"] = "".into()), Ok("1".into()));
    let words = |version: &str| {
        Err(format!(
            "Catalog provider profile version scryfall@{version} from the integration job snapshot was not found."
        ))
    };
    assert_eq!(of(&|of| of["profileVersion"] = "3".into()), words("3"));
    assert_eq!(
        of(&|of| of["ingestionUnitKey"] = "x:y:z".into()),
        words("1")
    );

    let idle = [stored("card", "1", 1, |row| {
        row.profile["capabilities"] = json!([])
    })];
    let snapshot =
        json!({ "providerKey": "scryfall", "profileKey": "card", "profileVersion": "1" });
    let words = "Provider 'scryfall' does not support background import.";
    let found = chosen(&idle, &Scope::default(), Some(&snapshot));
    assert_eq!(found.unwrap_err(), words);
}

#[test]
fn a_job_without_a_version_goes_by_the_one_that_is_active() {
    let versions = [
        stored("card", "3", 2, |row| row.lifecycle = "draft".into()),
        stored("card", "2", 3, |_| ()),
        stored("picture", "1", 1, |_| ()),
    ];
    let of = |said: Value| {
        let found = chosen(&versions, &scope(said), None);
        found.map(|found| (found.version.key.clone(), found.version.version.clone()))
    };
    let card = Ok(("card".to_owned(), "2".to_owned()));
    assert_eq!(
        of(json!({ "provider": "SCRYFALL", "profileKey": " card " })),
        card
    );
    let by_unit = json!({ "provider": "scryfall", "ingestionUnitKey": "scryfall:mtg:card" });
    assert_eq!(of(by_unit), card);
    let several = "Active versions: scryfall/picture@1 (scryfall:mtg:picture), scryfall/card@2 (scryfall:mtg:card).";
    let words = |by: &str| {
        Err(format!(
            "Catalog provider 'scryfall' has multiple active profile units for {by}. Select a profileKey or ingestionUnitKey. {several}"
        ))
    };
    let by = "no profileKey or ingestionUnitKey";
    assert_eq!(of(json!({ "provider": "scryfall" })), words(by));
    assert_eq!(of(json!({})), words(by));
    let words = |provider: &str| {
        Err(format!(
            "Provider '{provider}' does not support background import."
        ))
    };
    assert_eq!(of(json!({ "provider": "Another" })), words("another"));
    let none = chosen(&versions[..1], &Scope::default(), None);
    let words = "No active Catalog source observation import provider is configured.";
    assert_eq!(none.unwrap_err(), words);
}

#[test]
fn a_scope_names_one_set_or_one_card() {
    let plain = stored("card", "1", 1, |_| ());
    let of = |version: &Stored, said: Value| {
        targets(&scope(said), &version.version).map(|targets| {
            let [target] = targets.try_into().unwrap();
            let values = json!(target.values).to_string();
            (target.id, target.name, target.language, values)
        })
    };
    let told = |id: &str, name: &str, language: &str, values: &str| {
        Ok((id.into(), name.into(), language.into(), values.into()))
    };
    assert_eq!(
        of(&plain, json!({ "setId": "tsp", "setName": "Time Spiral" })),
        told(
            "set:tsp",
            "Time Spiral",
            "en",
            r#"{"expansionId":"tsp","languageCode":"en","setCode":"tsp","setId":"tsp","setName":"Time Spiral"}"#
        )
    );
    assert_eq!(
        of(&plain, json!({ "setName": "tsp", "language": "ja" })),
        told(
            "set:tsp",
            "tsp",
            "ja",
            r#"{"expansionId":"tsp","languageCode":"ja","setCode":"tsp","setId":"tsp","setName":"tsp"}"#
        )
    );
    let product = json!({ "productId": "9", "setId": "tsp" });
    let card = r#"{"cardId":"9","languageCode":"en"}"#;
    assert_eq!(
        of(&plain, product.clone()),
        told("card:9", "Card 9", "en", card)
    );
    let products = stored("card", "1", 1, |row| {
        row.profile["supportedScopes"] = json!(["product"]);
    });
    let whole = r#"{"languageCode":"en","productId":"9","productName":"Product 9"}"#;
    assert_eq!(
        of(&products, product.clone()),
        told("product:9", "Product 9", "en", whole)
    );
    let sealed = stored("card", "1", 1, |row| {
        row.profile["normalizedObservationMapping"] = json!({ "kind": "mtg-sealed-product" });
    });
    let values = r#"{"languageCode":"en","sealedProductId":"9"}"#;
    assert_eq!(
        of(&sealed, product),
        told("sealed:9", "Sealed product 9", "en", values)
    );
    let words = "Provider 'scryfall' integration unit 'scryfall:mtg:card' import requires a set code or card id.";
    assert_eq!(of(&plain, json!({})), Err(words.into()));
}

#[test]
fn an_import_finds_the_unit_that_asked_for_it() {
    let run = json!({
        "scope": {
            "productDomain": " Trading-Card ", "productForm": " ", "languageCode": "EN",
            "reference": { "kind": "Set", "scopeRecordId": " set_TSP " },
        },
        "selectedUnits": [
            { "unitKey": "other", "childExecutionScope": { "provider": "scryfall", "setId": "x" } },
            {
                "providerKey": "scryfall", "unitKey": "u", "displayName": "Cards", "role": "primary",
                "requirement": "required", "profileContentDigest": "d",
                "childExecutionScope": { "setId": "tsp ", "provider": "scryfall", "language": "", "n": 5 },
            },
        ],
    });
    let asked = scope(json!({ "provider": "scryfall", "setId": "tsp" }));
    let unit = sync::unit(&run, &asked).unwrap();
    assert_eq!(
        unit.scope,
        "17fb6039d8927231c26cc853227ca08dc20cd0ff2ab5c56ddb357d9511657706"
    );
    assert_eq!(
        (unit.unit.as_str(), unit.record.as_str()),
        ("u", " set_TSP ")
    );
    let child = r#"{"setId":"tsp ","provider":"scryfall","profileContentDigest":"d"}"#;
    assert_eq!(unit.child.to_string(), child);
    let another = scope(json!({ "provider": "scryfall", "setId": "other" }));
    assert_eq!(sync::unit(&run, &another), None);
    let mut unnamed = run;
    unnamed["selectedUnits"][1]["role"] = Value::Null;
    assert_eq!(sync::unit(&unnamed, &asked), None);
}

#[test]
fn an_import_tells_what_its_provider_was_asked() {
    let bulk = job::Estimate {
        strategy: job::BULK,
        requests: None,
        reason: Some("Nobody counted it.".into()),
        page_size: Some(250),
        fields: vec!["id", "name"],
        fallback: None,
        check: "checked".into(),
        credits: None,
        degraded: Some("It lags.".into()),
    };
    let told = json!({
        "unitKey": "a:b",
        "requestStrategy": "bulk-first",
        "estimateState": "estimate-unavailable",
        "estimatedRequestCount": null,
        "estimateReason": "Nobody counted it.",
        "actualRequestCount": 2,
        "pageCount": 2,
        "cacheHitCount": null,
        "cacheMissCount": null,
        "usageCheckState": "checked",
        "creditDiagnostic": null,
        "degradedDiagnostic": "It lags.",
        "bulkFirstConfirmed": true,
        "perRecordFallbackReason": null,
        "selectedFields": ["id", "name"],
        "pageSize": 250,
    });
    assert_eq!(bulk.evidence("a:b", 2), told);
    let members = ["actualRequestCount", "pageCount", "bulkFirstConfirmed"];
    let of = |estimate: &job::Estimate, addresses| {
        let told = estimate.evidence("a:b", addresses);
        members.map(|member| told[member].clone())
    };
    // One that failed before a record came.
    assert_eq!(of(&bulk, 0), [Value::Null, Value::Null, Value::Null]);
    let single = job::Estimate {
        strategy: "single-record",
        requests: Some(1),
        fallback: Some("It was asked for by its id."),
        ..bulk
    };
    assert_eq!(of(&single, 1), [json!(1), Value::Null, json!(false)]);
    assert_eq!(single.evidence("a:b", 1)["estimateState"], "estimated");
}

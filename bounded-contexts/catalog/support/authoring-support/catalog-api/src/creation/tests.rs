use super::*;
use crate::acceptance::tests::a_proposal;

/// The code of every reason that is only here, and what a caller is told of it.
pub fn reasons() -> [(&'static str, &'static str); 3] {
    [NEVER_PRINTED, STOPPED, UNAVAILABLE].map(|Reason(_, code, told)| (code, told))
}

fn given(released: Option<&str>, code: Option<&str>) -> Given {
    Given {
        parent: None,
        released: released.map(str::to_owned),
        code: code.map(str::to_owned),
    }
}

#[test]
fn a_caller_names_one_to_fifty_different_proposals() {
    let read = |proposals: Value| items(&json!({ "proposals": proposals }));
    let all = read(json!([
        { "proposalId": " a " },
        { "proposalId": "b", "officialSetCode": " B ", "releaseDate": "2024-02-29" },
        { "proposalId": "c", "officialSetCode": null, "releaseDate": null },
    ]));
    let item = |proposal: &str, given| Item {
        proposal: proposal.into(),
        given,
    };
    let none = given(None, None);
    let wanted = vec![
        item("a", none.clone()),
        item("b", given(Some("2024-02-29"), Some("B"))),
        item("c", none),
    ];
    assert_eq!(all, Some(wanted));
    let many = |count: usize| {
        let all = (0..count).map(|at| json!({ "proposalId": at.to_string() }));
        read(all.collect())
    };
    assert_eq!(many(MOST).map(|all| all.len()), Some(MOST));
    assert_eq!(many(MOST + 1), None);
    for wrong in [
        json!([]),
        json!({ "proposalId": "a" }),
        json!(null),
        json!(["a"]),
        json!([null]),
        json!([{}]),
        json!([{ "proposalId": " " }]),
        json!([{ "proposalId": 1 }]),
        json!([{ "proposalId": "a" }, { "proposalId": " a" }]),
        json!([{ "proposalId": "a", "parentScopeRecordId": null }]),
        json!([{ "proposalId": "a", "releaseDate": "2024-02-30" }]),
        json!([{ "proposalId": "a", "officialSetCode": " " }]),
        json!([{ "proposalId": "a", "name": "A" }]),
    ] {
        assert_eq!(read(wrong.clone()), None, "{wrong}");
    }
    let one = json!([{ "proposalId": "a" }]);
    assert_eq!(items(&json!({ "proposals": one, "more": 1 })), None);
    assert_eq!(items(&json!([one])), None);
    assert_eq!(items(&Value::Null), None);
}

#[test]
fn tcgdex_is_asked_about_the_set_a_proposal_is_named_after() {
    let asked = |more: Value, evidence: Value| {
        let mut proposal = json!({
            "productDomain": "pokemon", "scopeKind": "expansion", "name": "A", "evidence": evidence,
        });
        for (name, value) in more.as_object().unwrap() {
            proposal[name] = value.clone();
        }
        question(&a_proposal(proposal)).map(|one| (one.language, one.set))
    };
    let seen = |set: &str, language: Value, label: &str| {
        json!({
            "providerKey": "tcgdex", "externalId": set, "languageCode": language, "label": label,
        })
    };
    let found = |language: &str, set: &str| Some((language.to_owned(), set.to_owned()));
    let one = json!({ "1": seen("SV1", json!("ja"), "B") });
    assert_eq!(asked(json!({}), one.clone()), found("ja", "SV1"));
    for other in [
        json!({ "reviewStatus": "accepted" }),
        json!({ "productDomain": "magic", "scopeKind": "set" }),
        json!({ "scopeKind": "series" }),
    ] {
        assert_eq!(asked(other.clone(), one.clone()), None, "{other}");
    }
    for nothing in [
        json!({}),
        json!({ "1": null, "2": "x", "3": { "providerKey": "tcgdex" } }),
        json!({ "1": { "providerKey": "scrydex", "externalId": "a" } }),
    ] {
        assert_eq!(asked(json!({}), nothing.clone()), None, "{nothing}");
    }
    // Without a language it is English, and the last label of a set counts.
    let two = json!({
        "1": seen("sv1", json!(null), "B"), "2": seen("sv2", json!(""), "B"),
        "3": seen("sv1", json!("en"), "A"),
    });
    assert_eq!(asked(json!({}), two), found("en", "sv1"));
    let both = json!({ "1": seen("a", json!("en"), "A"), "2": seen("a", json!("ja"), "A") });
    assert_eq!(asked(json!({}), both), None);
    let neither = json!({ "1": seen("a", json!("en"), "B"), "2": seen("b", json!("en"), "C") });
    assert_eq!(asked(json!({}), neither), None);
}

#[test]
fn what_tcgdex_says_fills_only_what_nobody_else_says() {
    let said = Said::Facts {
        code: Some("T".into()),
        released: Some("2024-01-01".into()),
    };
    let bare = a_proposal(json!({ "officialSetCode": null, "releaseDate": null }));
    let whole = a_proposal(json!({}));
    let none = given(None, None);
    let own = given(Some("2023-01-01"), Some("C"));
    let told = given(Some("2024-01-01"), Some("T"));
    assert_eq!(with(&none, Some(&bare), Some(&said)), told);
    assert_eq!(with(&own, Some(&bare), Some(&said)), own);
    assert_eq!(with(&none, Some(&whole), Some(&said)), none);
    assert_eq!(with(&none, Some(&bare), None), none);
    assert_eq!(with(&own, None, None), own);
}

#[test]
fn a_mapping_that_could_be_of_another_set_waits() {
    let there = |more: Value| {
        let mut proposal = json!({
            "coordinates": { "setId": "1" }, "evidence": { BY: "a", "matchedBy": "code" },
        });
        for (name, value) in more.as_object().unwrap() {
            proposal[name] = value.clone();
        }
        Review {
            status: "proposed".into(),
            proposal,
        }
    };
    let own = json!({ "coordinates": { "setId": "1", "setName": "A" } });
    let other = json!({ "coordinates": { "setName": "1", "setId": "2" } });
    let plain = there(json!({}));
    assert_eq!(doubt(&plain, "a", Some(&own), false), None);
    for (there, proposal, own, is_elsewhere, reason) in [
        (&plain, "b", Some(&own), false, "mapped-by-someone-else"),
        (&plain, "a", None, true, "provider-names-differ"),
        (&plain, "a", Some(&other), true, "provider-set-differs"),
        (&plain, "a", Some(&own), true, "provider-set-used-elsewhere"),
        (
            &there(json!({ "evidence": { BY: "a", "matchedBy": "release-date-proximity" } })),
            "a",
            None,
            true,
            "matched-by-release-date",
        ),
    ] {
        let told = doubt(there, proposal, own, is_elsewhere);
        assert_eq!(told, Some(reason));
    }
}

fn busy() -> Stop {
    let error = BUSY.error(json!({}));
    Stop::Told(Answer::new(StatusCode::CONFLICT, json!({ "error": error })))
}

fn outcome(made: Result<Outcome, Stop>) -> Value {
    made.unwrap()[0].1.clone()
}

#[test]
fn a_request_ends_early_only_where_the_next_set_could_miss_something() {
    let refusal = || {
        let error = NEVER_PRINTED.error(json!({}));
        Err(Stop::Told(Answer::new(
            StatusCode::CONFLICT,
            json!({ "error": error }),
        )))
    };
    // Before anything was done, others who make sets are told as a refusal of all of it.
    let mut progress = Progress::default();
    assert!(progress.after("a", Err(busy())).is_err());
    assert_eq!(outcome(progress.after("a", refusal())), "refused");
    assert!(!progress.is_over);
    assert_eq!(outcome(progress.after("b", Err(busy()))), "not-started");
    assert!(progress.is_over);

    let failed = || Err(Failed("lost".into()).into());
    let conflict = || Err(Stop::Told(crate::command::conflict("x")));
    for stop in [failed(), conflict()] {
        let mut progress = Progress::default();
        assert_eq!(outcome(progress.after("a", stop)), "failed");
        assert!(progress.is_over);
    }
}

#[test]
fn every_outcome_is_counted() {
    let item = |outcome: &str| json!({ "outcome": outcome });
    let all = ["created", "refused", "created", "not-started"].map(item);
    let answer = answered(all.to_vec());
    let counts = json!({
        "created": 2, "already-created": 0, "refused": 1, "failed": 0, "not-started": 1,
    });
    assert_eq!(answer.body["counts"], counts);
    assert_eq!(answer.body["items"], json!(all));
}

use crate::{
    cut,
    measures::{Blueprint, Position, ProfileRow, Stored, is_settled, next, words},
};
use chase_sets_catalog_measure_resolution_runner::{Item, Stop, publish, resolve};
use chase_sets_projection_runner::Fact;
use serde_json::{Value, json};

mod recompute;
mod text;

fn profile(blueprint: Option<&str>, weight: i32) -> ProfileRow {
    ProfileRow::new(
        "active".into(),
        blueprint.map(str::to_owned),
        &json!([]),
        &json!([]),
        &json!([]),
        json!({ "measureVersion": weight.to_string() }),
    )
    .unwrap()
}

fn blueprint(id: &str) -> Blueprint {
    Blueprint {
        id: id.into(),
        rules: json!([]),
        order: json!([]),
        applicability: json!([]),
        blueprints_rebuild: None,
        options_rebuild: None,
        stored: None,
    }
}

fn stored(blueprint: Blueprint, profiles: &[ProfileRow], change: fn(&mut Stored)) -> Blueprint {
    let first = next(vec![blueprint.clone()], profiles).unwrap();
    let mut stored = Stored {
        fingerprint: first.fingerprint,
        after: "cat_7".into(),
        failed: 2,
        error: Some("cat_3: no".into()),
        is_completed: false,
        is_retry_due: false,
    };
    change(&mut stored);
    Blueprint {
        stored: Some(stored),
        ..blueprint
    }
}

#[test]
fn a_text_is_cut_by_utf_16_units() {
    assert_eq!(cut("abc", 3), "abc");
    assert_eq!(cut("abcd", 3), "abc");
    assert_eq!(cut("ab\u{1f600}", 4), "ab\u{1f600}");
    assert_eq!(cut("ab\u{1f600}", 3), "ab");
    assert_eq!(cut("abc", 0), "");
}

#[test]
fn a_fingerprint_is_of_what_a_blueprints_items_are_resolved_from() {
    let of = |blueprint: Blueprint, profiles: &[ProfileRow]| {
        next(vec![blueprint], profiles).unwrap().fingerprint
    };
    let profiles = [profile(None, 1), profile(Some("bp"), 2)];
    let first = of(blueprint("bp"), &profiles);
    // sha256 of [1,[],[],[["active",[],[],[],{"measureVersion":"1"}],["active",[],[],[],{"measureVersion":"2"}]]]
    assert_eq!(
        first,
        "5830cee08a8a8e862037c9a2595d759e5fb3c0e504d0eca0206aad33978bde11"
    );
    let others = [
        profiles[0].clone(),
        profile(Some("other"), 9),
        profiles[1].clone(),
    ];
    assert_eq!(of(blueprint("bp"), &others), first);
    assert_ne!(of(blueprint("other"), &others), first);
    for changed in [
        Blueprint {
            rules: json!([{ "dimensionId": "d" }]),
            ..blueprint("bp")
        },
        Blueprint {
            order: json!(["d"]),
            ..blueprint("bp")
        },
        Blueprint {
            applicability: json!([{ "dimensionId": "d", "optionId": "o", "appliesWhen": [{}] }]),
            ..blueprint("bp")
        },
        Blueprint {
            blueprints_rebuild: Some("3".into()),
            ..blueprint("bp")
        },
        Blueprint {
            options_rebuild: Some("3".into()),
            ..blueprint("bp")
        },
    ] {
        assert_ne!(of(changed, &profiles), first);
    }
}

#[test]
fn the_first_blueprint_with_items_left_goes_on_where_it_stopped() {
    let profiles = [profile(None, 1)];
    let done = |id| {
        stored(blueprint(id), &profiles, |stored| {
            stored.is_completed = true
        })
    };
    assert_eq!(next(vec![done("a"), done("b")], &profiles), None);

    let half = stored(blueprint("b"), &profiles, |_| {});
    let found = next(vec![done("a"), half.clone()], &profiles).unwrap();
    assert_eq!((&*found.blueprint, &*found.after), ("b", "cat_7"));
    assert_eq!(
        (found.failed, found.error.as_deref()),
        (2, Some("cat_3: no"))
    );

    // From the first item again: other rules, or an hour after some items failed.
    let over = |blueprint| {
        let found = next(vec![blueprint], &profiles).unwrap();
        assert_eq!((&*found.after, found.failed, found.error), ("", 0, None));
    };
    over(Blueprint {
        order: json!(["d"]),
        ..half
    });
    over(stored(blueprint("a"), &profiles, |stored| {
        (stored.is_completed, stored.is_retry_due) = (true, true);
    }));
}

#[test]
fn a_profile_is_read_as_its_list_gives_it() {
    let read = |categories: Value, options: Value, fields: Value| {
        ProfileRow::new(
            "active".into(),
            None,
            &categories,
            &options,
            &fields,
            json!({}),
        )
    };
    let odd = read(
        json!(["a", 1, null, true]),
        json!([null, { "dimensionId": "d", "optionId": "o", "more": 1 }, { "dimensionId": "d" }]),
        json!([{ "value": "v", "fieldId": "f" }, { "fieldId": "f", "value": 1 }, "x"]),
    )
    .unwrap();
    assert_eq!(odd.categories, json!(["a", "1", "null", "true"]));
    assert_eq!(
        odd.options.to_string(),
        r#"[{"dimensionId":"d","optionId":"o"}]"#
    );
    assert_eq!(odd.fields.to_string(), r#"[{"fieldId":"f","value":"v"}]"#);
    assert_eq!(
        read(json!("a"), json!({}), Value::Null).unwrap().categories,
        json!([])
    );
    assert!(read(json!([["a"]]), json!([]), json!([])).is_none());
}

#[test]
fn an_item_is_settled_when_its_last_publication_says_the_same() {
    let item = Item {
        id: "cat_1".into(),
        blueprint: "bp".into(),
        categories: json!([]),
        fields: json!([]),
        rules: json!([]),
        order: json!([]),
        applicability: json!([]),
    };
    let profiles = [profile(None, 1).matched()];
    let products = resolve(&item, &profiles).unwrap();
    let published: Vec<Fact> = publish(&item.id, &[], products)
        .unwrap()
        .into_iter()
        .map(|event| Fact {
            id: String::new(),
            stream: "catalog.product-measures-cat_1".into(),
            version: 1,
            position: 0,
            kind: event.kind.into(),
            payload: event.payload,
            recorded_at: String::new(),
            occurred_at: String::new(),
            trace_id: None,
        })
        .collect();
    assert_eq!(published.len(), 1);
    assert_eq!(is_settled(&item, &published, &profiles), Ok(true));
    assert_eq!(is_settled(&item, &[], &profiles), Ok(false));
    let other = [profile(None, 2).matched()];
    assert_eq!(is_settled(&item, &published, &other), Ok(false));
}

#[test]
fn a_failed_item_is_named_with_the_reason() {
    let mut position = Position {
        blueprint: "bp".into(),
        fingerprint: String::new(),
        after: String::new(),
        failed: 1,
        error: None,
    };
    position.fail("cat_1", &words(Stop::TooLarge(Some("prd_1".into()))));
    let error = "cat_1: Product Measure Publication exceeds 64512 bytes for Product prd_1.";
    assert_eq!(
        (position.failed, position.error.as_deref()),
        (2, Some(error))
    );
    let whole = words(Stop::TooLarge(None));
    assert_eq!(whole, "Product Measure Publication exceeds 64512 bytes.");
    position.fail("cat_1", &"x".repeat(600));
    assert_eq!(position.error.unwrap().len(), 500);
}

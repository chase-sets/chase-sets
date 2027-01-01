use super::*;
use crate::promotion::{
    binding::{Binding, Execution},
    item::STREAM,
    keys::{Key, Pair},
    source::{Revision, Source},
};
use serde_json::json;
use std::sync::Arc;

/// What an event says of an Item's address or its sizes.
fn entry(kind: &str, payload: Value) -> Entry {
    Entry {
        kind: kind.into(),
        payload,
        corrects: None,
        at: None,
    }
}

fn address(urls: &[&str]) -> Entry {
    entry(IMAGES_SET, json!({ "imageUrls": urls }))
}

fn sizes(names: &[&str]) -> Entry {
    let sets = names.iter().map(|name| {
        let url = |of: &str| json!({ "publicUrl": format!("{name}/{of}") });
        json!({ "source": url("source"), "variants": [url("thumbnail"), url("detail")] })
    });
    entry(
        ASSETS_SET,
        json!({ "productAssetSets": Value::from_iter(sets) }),
    )
}

fn other() -> Entry {
    entry("catalog.catalog-item.tags-set", json!({ "tags": [] }))
}

/// An Item with this history, a plan of one binding, and a record that named a picture once.
fn evidence(history: &[Entry], planned: &[Entry], baseline: usize) -> Evidence {
    let revision = |normalized| Revision {
        normalized,
        ..Revision::default()
    };
    let named = Arc::new(json!({ "imageUrls": ["provider/old"] }));
    let source = Source {
        revisions: vec![revision(Some(named)), revision(None)],
        versions: vec![1, 2],
    };
    let written = |entry: &Entry| Written {
        kind: entry.kind.clone().into(),
        payload: entry.payload.clone(),
    };
    let binding = Binding {
        key: Key::Product(Pair {
            provider: "p".into(),
            external: "1".into(),
        }),
        target: "a".into(),
        execution: Some(Execution {
            told: Value::Null,
            fingerprint: String::new(),
            baseline,
            batches: planned.iter().map(|entry| vec![written(entry)]).collect(),
        }),
    };
    let mut evidence = Evidence::default();
    let history = Arc::new(history.to_vec());
    evidence.histories.insert(format!("{STREAM}a"), history);
    evidence.sources.insert("record".into(), Arc::new(source));
    evidence.bindings.insert("key".into(), Some(binding));
    evidence.bindings.insert("another".into(), None);
    evidence
}

#[test]
fn an_operator_was_the_last_to_choose_a_picture_or_was_not() {
    let own = || vec![address(&["a/detail"]), sizes(&["a"])];
    let since = |more: &[Entry]| [own(), more.to_vec()].concat();
    for (name, history, is_shown) in [
        ("nothing", Vec::new(), false),
        ("no address", vec![other()], false),
        ("a promotion's", own(), false),
        ("an earlier picture's", since(&[sizes(&["b"])]), false),
        (
            "an earlier record's",
            vec![address(&["provider/old"])],
            false,
        ),
        ("an operator's", since(&[address(&["own"])]), true),
        (
            "an operator's, then sizes",
            vec![address(&["own"]), sizes(&["a"])],
            true,
        ),
        ("one of both", since(&[address(&["a/detail", "own"])]), true),
        (
            "a promotion's after it",
            [vec![address(&["own"])], own()].concat(),
            false,
        ),
        ("never one", vec![address(&[]), other()], false),
        (
            "taken away by a promotion",
            since(&[address(&[]), sizes(&[])]),
            false,
        ),
        ("taken away", since(&[address(&[])]), true),
        (
            "taken away, then sizes made again",
            since(&[address(&[]), sizes(&["a"])]),
            true,
        ),
        (
            "taken away, then something else",
            since(&[address(&[]), other(), sizes(&[])]),
            true,
        ),
    ] {
        assert_eq!(shows(&evidence(&history, &[], 0), "a"), is_shown, "{name}");
        assert_eq!(
            removed(&history),
            is_shown && name.starts_with("taken"),
            "{name}"
        );
    }
    assert!(!shows(&evidence(&since(&[address(&[])]), &[], 0), "b"));
}

#[test]
fn a_plan_that_was_begun_keeps_its_own_picture() {
    let history = [address(&["a/detail"]), sizes(&["a"]), address(&[])];
    let planned = [address(&[]), sizes(&[])];
    assert!(!shows(&evidence(&history, &planned, 2), "a"));
    // One without a picture has no say, and neither has one that is done.
    assert!(shows(&evidence(&history, &[other(), other()], 2), "a"));
    let done = [&history[..], &[other()]].concat();
    assert!(shows(&evidence(&done, &planned, 2), "a"));
}

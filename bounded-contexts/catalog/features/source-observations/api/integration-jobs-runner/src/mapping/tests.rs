use super::*;
use serde_json::json;

fn payload() -> Value {
    json!({
        "a": "x$&y", "n": 5, "t": " True ", "s": " Some  Text! ", "nul": null, "empty": [],
        "list": [{ "v": 1 }, { "v": null }, {}, { "v": "z" }],
        "obj": { "q": null }, "nested": { "list": [[1, 2], [3]] },
    })
}

/// What an expression says of the record, and what it tells.
fn read(selector: Value, transforms: Value) -> (Option<Value>, Vec<String>) {
    let of = json!({ "selector": selector, "transforms": transforms, "redaction": "none" });
    let mut told = Vec::new();
    let expression = Expression::read(&of).unwrap();
    let value = expression.value(&payload(), "f", &mut told);
    let told = told.iter().map(|one| format!("{}: {}", one.path, one.text));
    (value, told.collect())
}

fn at(path: &str) -> Value {
    json!({ "kind": "path", "path": path, "required": true, "nullPolicy": "diagnostic" })
}

fn says(selector: Value) -> (Option<Value>, Vec<String>) {
    read(selector, json!([]))
}

fn value(value: Value) -> (Option<Value>, Vec<String>) {
    (Some(value), Vec::new())
}

fn told(words: &[&str]) -> (Option<Value>, Vec<String>) {
    (None, words.iter().map(|&words| words.into()).collect())
}

#[test]
fn a_path_leads_through_members_and_places() {
    assert_eq!(says(at(".")), value(payload()));
    assert_eq!(says(at("list[3].v")), value("z".into()));
    assert_eq!(says(at("nested.list[0][1]")), value(2.into()));
    for gone in ["gone", "list[9]", "list.0", "a.b", "a[x]"] {
        let words = format!("f.selector.path: Required provider field '{gone}' was not present.");
        assert_eq!(says(at(gone)), told(&[&words]));
    }
    let null = "f.selector.nullPolicy: Provider field 'nul' resolved to null.";
    assert_eq!(says(at("nul")), told(&[null]));
    let lenient = |path: &str, nulls: &str| {
        says(json!({ "kind": "path", "path": path, "required": false, "nullPolicy": nulls }))
    };
    assert_eq!(lenient("nul", "allow-null"), value(Value::Null));
    assert_eq!(lenient("nul", "omit"), told(&[]));
    assert_eq!(lenient("gone", "omit"), told(&[]));
    assert_eq!(lenient("gone", "allow-null").1.len(), 1);
}

#[test]
fn the_first_member_that_is_there_is_taken() {
    let of = |selectors: Value, is_required: bool| {
        says(json!({ "kind": "coalesce", "selectors": selectors, "required": is_required }))
    };
    // One that is not there is no news, and one that is null is.
    let null = "f.selector.selectors.1.nullPolicy: Provider field 'nul' resolved to null.";
    let (found, news) = of(json!([at("gone"), at("nul"), at("n")]), true);
    assert_eq!((found, news), (Some(5.into()), vec![null.to_owned()]));
    let none = "f.selector: Required coalesce selector did not resolve any provider field.";
    assert_eq!(of(json!([at("gone")]), true), told(&[none]));
    assert_eq!(of(json!([at("gone")]), false), told(&[]));
    // An expression within one speaks for itself.
    let within =
        json!({ "kind": "array", "items": [{ "selector": at("gone"), "redaction": "none" }] });
    assert_eq!(of(json!([within]), true), value(json!([])));
}

#[test]
fn a_template_is_filled_as_javascript_replaces() {
    let of = |template: &str, is_required: bool| {
        let open = |selector: Value| json!({ "selector": selector, "redaction": "none" });
        says(
            json!({ "kind": "template", "template": template, "required": is_required, "values": {
            "a": open(at("a")), "n": open(at("n")), "o": open(at("empty")),
            "b": open(json!({ "kind": "constant", "value": "[$$|$`|$'|$1|$]{n}" })),
        } }),
        )
    };
    let unfit = "f.selector.values.o: Template selector values must resolve to string-compatible provider evidence.";
    for (template, filled) in [
        ("{a}-{n}", "x{a}y-5"),
        ("<{b}>", "<[$|<|>|$1|$]{n}>"),
        ("{}{n}", "{}5"),
        ("plain", "plain"),
    ] {
        assert_eq!(
            of(template, true),
            (Some(filled.into()), vec![unfit.into()])
        );
    }
    let missing = "f.selector: Template selector could not resolve value(s): x, o.";
    assert_eq!(of("{x}{o}{n}", true), told(&[unfit, missing]));
    assert_eq!(of("{x}", false), told(&[unfit]));
}

#[test]
fn a_list_and_an_object_hold_what_is_there() {
    let open = |selector: Value| json!({ "selector": selector, "redaction": "secret" });
    let object = |needs: Value| {
        says(
            json!({ "kind": "object", "omitIfMissing": needs, "fields": {
            "b": open(at("n")), "c": open(json!({ "kind": "path", "path": "gone", "required": false, "nullPolicy": "omit" })),
        } }),
        )
    };
    assert_eq!(object(json!(["b"])), value(json!({ "b": 5 })));
    assert_eq!(object(json!(["c"])), told(&[]));
    let map = |path: &str, empty: &str| {
        says(
            json!({ "kind": "array-map", "path": path, "item": open(at("v")), "emptyPolicy": empty }),
        )
    };
    let (found, news) = map("list", "diagnostic");
    assert_eq!(found, Some(json!([1, "z"])));
    assert_eq!(
        news[0],
        "f.selector.item.1.selector.nullPolicy: Provider field 'v' resolved to null."
    );
    assert_eq!(map("empty", "allow-empty"), value(json!([])));
    let empty = "f.selector.emptyPolicy: Provider array 'empty' was empty.";
    assert_eq!(
        map("empty", "diagnostic"),
        (Some(json!([])), vec![empty.into()])
    );
    let gone = "f.selector.path: Provider array 'nul' was not present.";
    assert_eq!(map("nul", "diagnostic"), told(&[gone]));
    let other = "f.selector.path: Provider field 'a' must be an array for array-map selectors.";
    assert_eq!(map("a", "diagnostic"), told(&[other]));
}

#[test]
fn a_transform_changes_what_it_can() {
    let of = |path: &str, transform: Value| read(at(path), json!([transform]));
    let coerced = |path, to: &str| of(path, json!({ "kind": "coerce", "to": to }));
    let changed =
        |path, operation: &str| of(path, json!({ "kind": "string", "operation": operation }));
    assert_eq!(coerced("n", "string"), value("5".into()));
    assert_eq!(coerced("t", "boolean"), value(true.into()));
    assert_eq!(coerced("obj", "json-object"), value(json!({ "q": null })));
    for (path, to, what) in [
        ("a", "number", "a number"),
        ("a", "boolean", "boolean"),
        ("obj", "string", "string"),
        ("obj", "json-array", "a JSON array"),
        ("list", "json-object", "a JSON object"),
    ] {
        let words = format!("f.transforms.0: Provider evidence could not be coerced to {what}.");
        assert_eq!(coerced(path, to), told(&[&words]));
    }
    assert_eq!(changed("s", "trim"), value("Some  Text!".into()));
    assert_eq!(changed("s", "uppercase"), value(" SOME  TEXT! ".into()));
    assert_eq!(changed("s", "slug"), value("some-text".into()));
    let words = "f.transforms.0: String transforms require string provider evidence.";
    assert_eq!(changed("n", "trim"), told(&[words]));

    // There are no tables and no functions.
    let lookup = |unknown: &str| {
        of(
            "n",
            json!({ "kind": "lookup", "tableKey": "t", "unknownPolicy": unknown }),
        )
    };
    let miss = "f.transforms.0.tableKey: Provider evidence did not match lookup table 't'.";
    assert_eq!(lookup("omit"), told(&[]));
    assert_eq!(lookup("diagnostic"), told(&[miss]));
    assert_eq!(
        lookup("review-evidence"),
        (Some(5.into()), vec![miss.into()])
    );
    let words = "f.transforms.0.functionKey: Named transform 'x' is not registered for this interpreter run.";
    assert_eq!(
        of(
            "n",
            json!({ "kind": "named-transform", "functionKey": "x" })
        ),
        told(&[words])
    );
    let words =
        "f.selector.functionKey: Named selector 'x' is not registered for this interpreter run.";
    assert_eq!(
        says(json!({ "kind": "named-runtime-selector", "functionKey": "x" })),
        told(&[words])
    );
}

#[test]
fn a_text_is_the_number_javascript_reads_in_it() {
    for (text, is) in [
        ("", Some(0.0)),
        ("0x1F", Some(31.0)),
        ("0b101", Some(5.0)),
        ("0o17", Some(15.0)),
        ("1e3", Some(1000.0)),
        (".5", Some(0.5)),
        ("5.", Some(5.0)),
        ("+5", Some(5.0)),
        ("9007199254740993", Some(9007199254740992.0)),
        (".", None),
        ("0x", None),
        ("1_0", None),
        ("Infinity", None),
        ("nan", None),
        ("1e400", None),
        ("12px", None),
    ] {
        assert_eq!(number(text), is, "{text}");
    }
}

#[test]
fn what_is_no_expression_is_not_read() {
    for of in [
        json!({}),
        json!({ "selector": { "kind": "other" } }),
        json!({ "selector": { "kind": "path", "path": "a", "nullPolicy": "other" } }),
        json!({ "selector": at("a"), "transforms": [{ "kind": "coerce", "to": "date" }] }),
    ] {
        assert_eq!(Expression::read(&of), None, "{of}");
    }
}

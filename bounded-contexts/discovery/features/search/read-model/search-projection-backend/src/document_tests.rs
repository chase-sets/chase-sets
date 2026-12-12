use super::*;
use serde::Deserialize;

const ORACLE: &str = include_str!("../document-binds.ndjson");

fn item_binds(d: &Document<'_>) -> Value {
    let i = d.item;
    json!([
        "document",
        i.catalog_item_id,
        i.slug,
        i.language_code,
        d.title_i18n,
        i.title,
        d.subtitle_i18n,
        i.subtitle,
        d.display_badges,
        d.description_i18n,
        i.description,
        i.blueprint_id,
        d.blueprint_name,
        i.status,
        d.category_names,
        d.category_slugs,
        d.tags,
        d.field_values_text,
        d.field_filter_values,
        d.reference_filter_values,
        d.dimension_filter_values,
        d.image_urls,
        d.product_asset_sets,
        d.image_fallback,
        d.set_code,
        d.card_number,
        d.english[0],
        d.english[1],
        d.english[2],
        d.english[3],
        d.simple[0],
        d.simple[1],
        d.simple[2],
        d.simple[3],
        d.embedded_text_hash,
        i.updated_at
    ])
}

#[test]
fn actual_typescript_refresh_binds_including_json_bytes() {
    let mut lines = ORACLE.lines();
    let shared: Value = serde_json::from_str(lines.next().unwrap()).unwrap();
    let mirrors: Mirrors = serde_json::from_value(shared.clone()).unwrap();
    let children: Vec<ItemRow> = serde_json::from_value(shared["children"].clone()).unwrap();
    let (_, crate::Write::ReplaceContents { lines: planned, .. }) = crate::contents::plan(&json!({
        "containerCatalogItemId":"box","containerProductId":null,"lines":shared["lines"]
    }))
    .unwrap() else {
        panic!("expected contents")
    };
    assert_eq!(lines.clone().count(), 11);
    for (case, line) in lines.enumerate() {
        let row: Value = serde_json::from_str(line).unwrap();
        let item: ItemRow = serde_json::from_value(row["item"].clone()).unwrap();
        let mut writes = Vec::new();
        let mut contents = Vec::new();
        for line in &planned {
            let child = children
                .iter()
                .find(|child| child.catalog_item_id == line.contained_item);
            let text = content_text(child).unwrap();
            writes.push(json!([
                "contents",
                line.contained_item,
                crate::tests::js_number(line.weight),
                text.content_search_text,
                text.content_search_text_simple
            ]));
            contents.push(text);
        }
        let document = mirrors
            .document(Some(&item), &contents, row["enabled"].as_bool().unwrap())
            .unwrap()
            .unwrap();
        if let Some(repair) = &document.category_repair {
            writes.push(json!([
                "categories",
                item.catalog_item_id,
                repair,
                item.updated_at
            ]));
        }
        writes.push(item_binds(&document));
        writes.push(json!([
            "terms",
            item.catalog_item_id,
            document.identity_terms
        ]));
        let expected = row["writes"].as_array().unwrap();
        assert_eq!(writes.len(), expected.len());
        for (actual, expected) in writes.iter().zip(expected) {
            let actual = actual.as_array().unwrap();
            let expected = expected.as_array().unwrap();
            assert_eq!(actual.len(), expected.len());
            for (index, (a, b)) in actual.iter().zip(expected).enumerate() {
                assert_eq!(a, b, "case {case}, {} bind {index}", actual[0]);
            }
        }
    }
}

#[test]
fn mirror_rows_require_named_properties() {
    assert!(Blueprint::deserialize(json!(["id", "name"])).is_err());
    fn refuses<T: serde::de::DeserializeOwned>(row: Value) {
        assert!(serde_json::from_value::<T>(row).is_err());
    }
    refuses::<Mirrors>(json!([[], [], [], [], []]));
    refuses::<Blueprint>(json!(["id", "name"]));
    refuses::<ActiveCategory>(json!(["id", "name", "slug"]));
    refuses::<FieldRow>(json!(["id", "key", "name", "string", true]));
    refuses::<FieldValue>(json!(["id", "value"]));
    refuses::<ReferenceRow>(json!(["id", "type", "key", "name", {}, []]));
    refuses::<DimensionOption>(json!(["id", "name", "numeric", "opt", "label", 0, 1, 2]));
    refuses::<ContentText>(json!(["text", "simple"]));
    refuses::<ItemRow>(json!([
        "id",
        "slug",
        "en",
        null,
        "title",
        null,
        null,
        [],
        null,
        "description",
        null,
        "active",
        [],
        [],
        [],
        [],
        [],
        null,
        {},
        "now"
    ]));
    let item: Value = serde_json::from_str(ORACLE.lines().nth(1).unwrap()).unwrap();
    let mut row = item["item"].clone();
    row["field_values"] = json!([["id", "value"]]);
    refuses::<ItemRow>(row);
}

#[test]
fn malformed_collections_cannot_supply_a_document_or_repair() {
    let fixture: Value = serde_json::from_str(ORACLE.lines().nth(1).unwrap()).unwrap();
    for (column, malformed) in [
        ("category_ids", json!(["z", true, "z"])),
        ("category_ids", json!("z")),
        ("tags", json!(42)),
        ("tags", json!(["Foil", 4])),
        ("image_urls", json!("not-an-array")),
        ("image_urls", json!(["first", null])),
        ("display_badges", json!({})),
        ("product_asset_sets", json!(false)),
    ] {
        let mut row = fixture["item"].clone();
        row[column] = malformed;
        assert!(serde_json::from_value::<ItemRow>(row).is_err(), "{column}");
    }
}

#[test]
fn explicit_nulls_and_opaque_members_preserve_ordered_category_repair() {
    let mirrors: Mirrors = serde_json::from_str(ORACLE.lines().next().unwrap()).unwrap();
    let fixture: Value = serde_json::from_str(ORACLE.lines().nth(1).unwrap()).unwrap();
    let mut row = fixture["item"].clone();
    for column in ["blueprint_id", "subtitle"] {
        row.as_object_mut().unwrap().remove(column);
        assert!(
            serde_json::from_value::<ItemRow>(row.clone()).is_err(),
            "{column}"
        );
        row[column] = Value::Null;
    }
    row["field_values"] = json!([{"fieldId":"text"}]);
    row["display_badges"] = json!([null, 2, "badge"]);
    row["product_asset_sets"] = json!([false, {"urls":[]}]);
    let item: ItemRow = serde_json::from_value(row).unwrap();
    let doc = mirrors.document(Some(&item), &[], true).unwrap().unwrap();
    assert_eq!(
        doc.category_repair.as_deref(),
        Some(r#"["z","a","absent"]"#)
    );
    assert_eq!(doc.display_badges, r#"[null,2,"badge"]"#);
    assert_eq!(doc.product_asset_sets, r#"[false,{"urls":[]}]"#);
    assert_eq!(doc.blueprint_name, None);
    assert_eq!(doc.dimension_filter_values, "[]");
}

#[test]
fn non_finite_option_text_never_binds_as_null() {
    let mut mirrors: Mirrors = serde_json::from_str(ORACLE.lines().next().unwrap()).unwrap();
    for input in ["NaN", "Infinity", "-inf", "1e9999", "bogus"] {
        mirrors.dimensions[0].numeric_value = json!(input);
        assert_eq!(
            mirrors.dimensions[0].filter(),
            Err(crate::DecodeError::InvalidPayload("numeric_value")),
            "{input}"
        );
    }
}

#[test]
fn integral_dimension_values_are_serialized_as_js_numbers() {
    let mut lines = ORACLE.lines();
    let mut mirrors: Mirrors = serde_json::from_str(lines.next().unwrap()).unwrap();
    let fixture: Value = serde_json::from_str(lines.next().unwrap()).unwrap();
    let item: ItemRow = serde_json::from_value(fixture["item"].clone()).unwrap();
    mirrors.dimensions[0].numeric_value = json!("1.00");
    mirrors.dimensions[1].numeric_value = json!(-0.0);
    let document = mirrors.document(Some(&item), &[], true).unwrap().unwrap();
    let filters: Value = serde_json::from_str(&document.dimension_filter_values).unwrap();
    assert_eq!(filters[0]["numericValue"], json!(1));
    assert_eq!(filters[1]["numericValue"], json!(0));
}

#[test]
fn inherited_locale_cannot_supply_document_or_facet_text() {
    let mut lines = ORACLE.lines();
    let mirrors: Mirrors = serde_json::from_str(lines.next().unwrap()).unwrap();
    let fixture: Value = serde_json::from_str(lines.next().unwrap()).unwrap();
    let mut item: ItemRow = serde_json::from_value(fixture["item"].clone()).unwrap();
    for (key, values) in [
        ("constructor", json!({"fr":"first"})),
        ("charAt", json!("abc")),
        ("map", json!(["first"])),
        ("toFixed", json!(1)),
    ] {
        let map = json!({"defaultLocale":key, "values":values});
        item.title_i18n = map.clone();
        assert!(matches!(
            content_text(Some(&item)),
            Err(crate::DecodeError::InvalidPayload("defaultLocale"))
        ));
        assert!(matches!(
            mirrors.document(Some(&item), &[], true),
            Err(crate::DecodeError::InvalidPayload("defaultLocale"))
        ));
        item.title_i18n = fixture["item"]["title_i18n"].clone();
        item.field_values = vec![FieldValue {
            field_id: "text".into(),
            value: map,
        }];
        assert!(matches!(
            mirrors.document(Some(&item), &[], true),
            Err(crate::DecodeError::InvalidPayload("defaultLocale"))
        ));
        item.field_values.clear();
    }
    item.title_i18n = json!({"defaultLocale":"constructor","values":{"en":"English"}});
    item.field_values = vec![FieldValue {
        field_id: "text".into(),
        value: json!({"defaultLocale":"constructor","values":{"constructor":"own"}}),
    }];
    let document = mirrors.document(Some(&item), &[], true).unwrap().unwrap();
    assert_eq!(document.field_values_text, "own");
    assert!(document.english[2].contains("English"));
}

#[test]
fn archived_or_missing_sources_never_supply_an_upsert() {
    let mut lines = ORACLE.lines();
    let mirrors: Mirrors = serde_json::from_str(lines.next().unwrap()).unwrap();
    let fixture: Value = serde_json::from_str(lines.next().unwrap()).unwrap();
    let mut item: ItemRow = serde_json::from_value(fixture["item"].clone()).unwrap();
    item.status = "archived".into();
    for source in [Some(&item), None] {
        assert!(mirrors.document(source, &[], true).unwrap().is_none());
        assert!(content_text(source).unwrap().content_search_text.is_empty());
    }
}

use super::*;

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
    assert_eq!(lines.clone().count(), 4);
    for (case, line) in lines.enumerate() {
        let row: Value = serde_json::from_str(line).unwrap();
        let item: ItemRow = serde_json::from_value(row["item"].clone()).unwrap();
        let mut writes = Vec::new();
        let mut contents = Vec::new();
        for line in &planned {
            let child = children
                .iter()
                .find(|child| child.catalog_item_id == line.contained_item);
            let text = content_text(child);
            writes.push(json!([
                "contents",
                line.contained_item,
                line.weight,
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
                if a.is_number() && b.is_number() {
                    assert_eq!(a.as_f64(), b.as_f64());
                } else {
                    assert_eq!(a, b, "case {case}, {} bind {index}", actual[0]);
                }
            }
        }
    }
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
        assert!(content_text(source).content_search_text.is_empty());
    }
}

use super::*;
use serde_json::{Value, json};
use std::collections::HashSet;

const FIXTURES: &str = include_str!("../handler-binds.ndjson");

fn status_name(status: &Status) -> &'static str {
    match status {
        Status::Active => "active",
        Status::Deprecated => "deprecated",
        Status::Archived => "archived",
    }
}

// Project only planned values into the incumbent recorder's argument order.
// This doesn't execute SQL, synthesize a document or read a target.
fn item_binds(id: &str, at: &str, item: &ItemWrite) -> Value {
    match item {
        ItemWrite::Create {
            language,
            slug,
            title,
            subtitle,
            description,
        } => json!([
            "search_catalog_items",
            id,
            slug,
            language,
            title.map.to_string(),
            title.resolved,
            subtitle.as_ref().map(|t| &t.map),
            subtitle.as_ref().map(|t| &t.resolved),
            description.map.to_string(),
            description.resolved,
            "draft",
            at
        ]),
        ItemWrite::Display {
            language,
            slug,
            title,
            subtitle,
            badges,
        } => json!([
            "search_catalog_items.slug",
            id,
            slug,
            language,
            title.map.to_string(),
            title.resolved,
            subtitle.as_ref().map(|t| t.map.to_string()),
            subtitle.as_ref().map(|t| &t.resolved),
            json!(badges).to_string(),
            at
        ]),
        ItemWrite::Aliases { language, aliases } if aliases.is_empty() => {
            json!(["search_catalog_items.resolved_aliases", id, language, at])
        }
        ItemWrite::Aliases { language, aliases } => json!([
            "search_catalog_items.resolved_aliases",
            id,
            language,
            json!(aliases).to_string(),
            at
        ]),
        ItemWrite::Description(t) => json!([
            "search_catalog_items.description_i18n",
            t.map.to_string(),
            t.resolved,
            at,
            id
        ]),
        ItemWrite::Blueprint(bp) => json!(["search_catalog_items.blueprint_id", bp, at, id]),
        ItemWrite::ReplaceField { field_id, value } => {
            let mut element = json!({"fieldId":field_id});
            if let Some(value) = value {
                element["value"] = value.clone();
            }
            json!([
                "search_catalog_items.field_values",
                field_id,
                element.to_string(),
                at,
                id
            ])
        }
        ItemWrite::ClearField(f) => json!(["search_catalog_items.field_values", f, at, id]),
        ItemWrite::AppendUniqueCategory(c) | ItemWrite::RemoveCategory(c) => json!([
            "search_catalog_items.category_ids",
            json!(c).to_string(),
            at,
            id
        ]),
        ItemWrite::Status(s) => json!(["search_catalog_items.status", status_name(s), at, id]),
        ItemWrite::Tags(tags) => {
            json!(["search_catalog_items.tags", json!(tags).to_string(), at, id])
        }
        ItemWrite::ImageUrls(urls) => json!([
            "search_catalog_items.image_urls",
            json!(urls).to_string(),
            at,
            id
        ]),
        ItemWrite::ProductAssetSets(sets) => json!([
            "search_catalog_items.product_asset_sets",
            json!(sets).to_string(),
            at,
            id
        ]),
        ItemWrite::ImageFallback(f) => json!(["search_catalog_items.image_fallback", f, at, id]),
    }
}

pub(crate) fn js_number(value: f64) -> Value {
    serde_json::from_str(ryu_js::Buffer::new().format(value)).unwrap()
}

fn binds(plan: &Plan) -> Vec<Value> {
    let id = &plan.id;
    let at = &plan.recorded_at;
    let mut rows = Vec::new();
    match &plan.write {
        Write::Item(item) => rows.push(item_binds(id, at, item)),
        Write::ReplaceContents { product_id, lines } => {
            rows.push(json!(["search_product_contents", id, product_id]));
            for line in lines {
                rows.push(json!([
                    "search_product_contents",
                    line.line_id,
                    line.container_item,
                    line.container_product,
                    line.contained_item,
                    line.contained_product,
                    line.content_type,
                    js_number(line.weight),
                    at
                ]));
            }
        }
        Write::CreateBlueprint(name) | Write::ReviseBlueprint(name) => {
            rows.push(json!(["search_catalog_blueprints", id, name, at]))
        }
        Write::ReplaceDimensions(rules) => {
            rows.push(json!(["search_catalog_blueprint_dimensions", id]));
            for r in rules {
                rows.push(json!([
                    "search_catalog_blueprint_dimensions",
                    id,
                    r.dimension_id,
                    r.required,
                    json!(r.allowed_option_ids).to_string(),
                    json!(r.applies_when).to_string(),
                    r.display_order,
                    at
                ]));
            }
        }
        Write::UpsertField {
            key,
            name,
            value_type,
            filterable,
            searchable,
            sortable,
        } => rows.push(json!([
            "search_catalog_fields",
            id,
            key,
            name,
            value_type,
            filterable,
            searchable,
            sortable,
            at
        ])),
        Write::CreateReference(r) | Write::ReviseReference(r) => {
            let mut row = vec![
                json!("search_catalog_reference_records"),
                json!(id),
                json!(r.type_key),
                json!(r.key),
                json!(r.slug),
                json!(r.name),
                json!(r.attributes.to_string()),
                json!(json!(r.relationships).to_string()),
            ];
            if matches!(plan.write, Write::CreateReference(_)) {
                row.push(json!("draft"));
            }
            row.push(json!(at));
            rows.push(Value::Array(row));
        }
        Write::ReferenceStatus(s) => rows.push(json!([
            "search_catalog_reference_records.status",
            status_name(s),
            at,
            id
        ])),
        Write::UpsertDimension { name, value_kind } => rows.push(json!([
            "search_catalog_dimensions",
            id,
            name,
            value_kind,
            at
        ])),
        Write::UpsertOption {
            option_id,
            code,
            label,
            display_order,
            numeric_value,
            status,
            applies_when,
        } => {
            let mut row = vec![
                json!("search_catalog_dimension_options"),
                json!(option_id),
                json!(id),
                json!(code),
                json!(label),
                json!(display_order),
                json!(numeric_value.map(js_number)),
                json!(status),
                json!(at),
            ];
            row.extend(applies_when.as_ref().map(|v| json!(v.to_string())));
            rows.push(Value::Array(row));
        }
        Write::ReorderOptions(orders) => {
            for order in orders {
                rows.push(json!([
                    "search_catalog_dimension_options.display_order",
                    order.display_order,
                    at,
                    id,
                    order.option_id
                ]));
            }
        }
        Write::UpsertCategory {
            name,
            slug,
            position,
            ..
        } => rows.push(json!([
            "search_catalog_categories",
            id,
            slug,
            name,
            "draft",
            position.to_string(),
            at
        ])),
        Write::CategoryStatus { status, position } => rows.push(json!([
            "search_catalog_categories.status",
            id,
            status_name(status),
            position.to_string(),
            at
        ])),
    }
    if let Some(r) = plan.redirect(Some("before"), true) {
        rows.push(json!([
            "slug_redirects",
            r.entity_kind,
            r.previous_slug,
            r.entity_id,
            r.next_slug,
            r.updated_at
        ]));
    }
    rows
}

#[test]
fn every_handler_matches_the_real_incumbent_mirror_and_redirect_binds() {
    let mut roster = HashSet::new();
    for line in FIXTURES.lines() {
        let event: CatalogTransportEvent = serde_json::from_str(line).unwrap();
        let expected: Value = serde_json::from_str(line).unwrap();
        let plan = event.plan().unwrap();
        let name = event.event_type.as_str();
        assert_eq!(json!(binds(&plan)), expected["writes"], "{name}");
        assert_eq!(plan, event.plan().unwrap());
        let refresh = match name {
            "catalog.category.created" | "catalog.blueprint.created" => Refresh::None,
            "catalog.catalog-item.created"
            | "catalog.catalog-item.published"
            | "catalog.catalog-item.archived"
            | "catalog.catalog-item.retired"
            | "catalog.catalog-item.display-identity-resolved" => {
                Refresh::ItemAndContainingProducts
            }
            _ if name.starts_with("catalog.category.") => Refresh::Category,
            _ if name.starts_with("catalog.field.") => Refresh::Field,
            _ if name.starts_with("catalog.dimension.") => Refresh::Dimension,
            _ if name.starts_with("catalog.reference-record.") => Refresh::ReferenceGraph,
            _ if name.starts_with("catalog.blueprint.") => Refresh::Blueprint,
            _ => Refresh::Item,
        };
        assert_eq!(plan.refresh(), refresh, "{name}");
        match name {
            "catalog.catalog-item.category-assigned" => assert!(matches!(
                plan.write,
                Write::Item(ItemWrite::AppendUniqueCategory(_))
            )),
            "catalog.catalog-item.category-removed" => assert!(matches!(
                plan.write,
                Write::Item(ItemWrite::RemoveCategory(_))
            )),
            _ => (),
        }
        let mut wrong_stream = expected;
        wrong_stream["streamId"] = json!("wrong-prefix");
        let wrong = serde_json::from_value::<CatalogTransportEvent>(wrong_stream)
            .unwrap()
            .plan();
        if name.ends_with(".created") || name.ends_with("resolved") {
            assert_eq!(wrong, Ok(plan), "{name}");
        } else {
            assert_eq!(wrong, Err(DecodeError::WrongStream), "{name}");
        }
        roster.insert(event.event_type);
    }
    assert_eq!(roster.len(), 38);
}

fn plan(kind: &str, stream: &str, data: Value) -> Result<Plan, DecodeError> {
    serde_json::from_value::<CatalogTransportEvent>(json!({
        "type":format!("catalog.{kind}"),"streamId":format!("catalog.{stream}-123"),
        "data":data,"timing":{"recordedAt":"now"},"globalPosition":"17"
    }))
    .unwrap()
    .plan()
}

#[test]
fn only_named_event_and_timing_objects_can_plan() {
    let kind = "catalog.blueprint.created";
    let data = json!({"blueprintId":"bp","name":"named"});
    let timing = json!({"recordedAt":"now"});
    let mut event = json!({"type":kind,"data":data,"timing":timing});
    let decode = serde_json::from_value::<CatalogTransportEvent>;
    let named = decode(event.clone()).unwrap().plan().unwrap();
    assert_eq!(named.recorded_at, "now");
    assert_eq!(named.write, Write::CreateBlueprint("named".into()));
    event["timing"] = json!(["now"]);
    assert!(decode(event.clone()).is_err());
    assert!(decode(json!([kind, null, data, null, timing])).is_err());
    event["timing"] = timing;
    event["streamId"] = json!(7);
    event["globalPosition"] = json!(42);
    assert_eq!(decode(event.clone()).unwrap().plan(), Ok(named));
    event["type"] = json!("catalog.blueprint.revised");
    assert_eq!(decode(event).unwrap().plan(), Err(DecodeError::WrongStream));
}

#[test]
fn localized_defaults_refuse_inherited_but_not_own_translations() {
    let blueprint = |key: &str, values: Value| {
        plan(
            "blueprint.created",
            "blueprint",
            json!({"blueprintId":"bp","name":{"defaultLocale":key,"values":values}}),
        )
        .map(|p| p.write)
    };
    for (key, values) in [
        ("constructor", json!("abc")),
        ("charAt", json!("abc")),
        ("map", json!(["first"])),
        ("hasOwnProperty", json!(["first"])),
        ("toFixed", json!(1)),
    ] {
        assert_eq!(
            blueprint(key, values),
            Err(DecodeError::InvalidPayload("defaultLocale")),
            "{key}"
        );
    }
    for (key, values, expected) in [
        (
            "constructor",
            json!({"fr":"first","constructor":"own"}),
            "own",
        ),
        ("constructor", json!({"en":"English"}), "English"),
        ("map", json!("abc"), "a"),
        ("charAt", json!(["first"]), "first"),
    ] {
        assert_eq!(
            blueprint(key, values),
            Ok(Write::CreateBlueprint(expected.into()))
        );
    }
}

#[test]
fn redirect_needs_a_real_change_and_category_must_have_applied() {
    for (kind, stream, data, guarded) in [
        ("category.revised", "category", json!({"name":"new"}), true),
        (
            "reference-record.revised",
            "reference-record",
            json!({"typeKey":"set","key":"new"}),
            false,
        ),
        (
            "catalog-item.display-identity-resolved",
            "item",
            json!({"catalogItemId":"item","title":"new"}),
            false,
        ),
    ] {
        let plan = plan(kind, stream, data).unwrap();
        let next = plan.redirect(Some("old"), true).unwrap().next_slug;
        for old in [None, Some(""), Some(next)] {
            assert_eq!(plan.redirect(old, true), None);
        }
        assert_eq!(plan.redirect(Some("old"), false).is_none(), guarded);
    }
}

#[test]
fn absent_null_and_non_text_selectors_cannot_turn_into_broad_removals() {
    for (kind, key) in [
        ("catalog-item.category-assigned", "categoryId"),
        ("catalog-item.category-removed", "categoryId"),
        ("catalog-item.field-value-set", "fieldId"),
        ("catalog-item.field-value-cleared", "fieldId"),
    ] {
        for data in [json!({}), json!({key:null}), json!({key:12})] {
            assert_eq!(
                plan(kind, "item", data),
                Err(DecodeError::InvalidPayload(key))
            );
        }
    }
}

#[test]
fn refuse_driver_coercions_and_throwing_inputs_instead_of_substituting_defaults() {
    for (kind, stream, data, field) in [
        (
            "catalog-item.created",
            "item",
            json!({"itemId":12}),
            "itemId",
        ),
        (
            "catalog-item.created",
            "item",
            json!({"itemId":"x","languageCode":false}),
            "languageCode",
        ),
        (
            "catalog-item.display-identity-resolved",
            "item",
            json!({"catalogItemId":"x","title":"t","subtitle":false}),
            "subtitle",
        ),
        (
            "catalog-item.metadata-revised",
            "item",
            json!({"description":{"defaultLocale":"en","values":null}}),
            "values",
        ),
        (
            "catalog-item.created",
            "item",
            json!({"itemId":"i","title":{"defaultLocale":"en","values":{"en":12}}}),
            "translation",
        ),
        ("catalog-item.tags-set", "item", json!({"tags":[1]}), "tags"),
        (
            "catalog-item.image-urls-set",
            "item",
            json!({}),
            "imageUrls",
        ),
        (
            "catalog-item.image-fallback-set",
            "item",
            json!({"imageFallback":null}),
            "imageFallback",
        ),
        (
            "blueprint.dimensions-set",
            "blueprint",
            json!({"dimensionRules":{}}),
            "dimensionRules",
        ),
        (
            "blueprint.dimensions-set",
            "blueprint",
            json!({"dimensionRules":[{}]}),
            "dimensionId",
        ),
        (
            "dimension.options-reordered",
            "dimension",
            json!({"optionIds":null}),
            "optionIds",
        ),
        (
            "dimension.options-reordered",
            "dimension",
            json!({"optionIds":[null]}),
            "optionIds",
        ),
        (
            "dimension.option-revised",
            "dimension",
            json!({"optionId":"a","displayOrder":"5"}),
            "displayOrder",
        ),
        (
            "dimension.option-added",
            "dimension",
            json!({"optionId":"a","displayOrder":2147483648_i64}),
            "displayOrder",
        ),
        (
            "dimension.option-added",
            "dimension",
            json!({"optionId":"a","numericValue":"1"}),
            "numericValue",
        ),
        (
            "product-contents.resolved",
            "item",
            json!({"containerCatalogItemId":"box","containerProductId":null,"lines":[null]}),
            "line",
        ),
        (
            "product-contents.resolved",
            "item",
            json!({"containerCatalogItemId":"box","containerProductId":null}),
            "lines",
        ),
        (
            "product-contents.resolved",
            "item",
            json!({"containerCatalogItemId":"box","lines":[]}),
            "containerProductId",
        ),
        (
            "product-contents.resolved",
            "item",
            json!({"containerCatalogItemId":"box","containerProductId":null,"lines":[{
                "resolutionStatus":"resolved","containedCatalogItemId":"inner","lineId":"one",
                "containerCatalogItemId":"box","containerProductId":null,"contentTypeId":"part"
            }]}),
            "containedProductId",
        ),
    ] {
        assert_eq!(
            plan(kind, stream, data),
            Err(DecodeError::InvalidPayload(field)),
            "{kind}"
        );
    }
    assert_eq!(
        plan("category.unknown", "category", json!({})),
        Err(DecodeError::UnknownEvent)
    );
}

#[test]
fn only_category_mirror_writes_require_an_exact_bigint_position() {
    for position in [
        Value::Null,
        json!(42),
        json!("9223372036854775808"),
        json!("3.5"),
    ] {
        let mut event: CatalogTransportEvent = serde_json::from_value(json!({
            "type":"catalog.category.archived","streamId":"catalog.category-c",
            "data":{},"timing":{"recordedAt":"now"},"globalPosition":position
        }))
        .unwrap();
        assert_eq!(
            event.plan(),
            Err(DecodeError::InvalidPayload("globalPosition"))
        );
        event.event_type = "catalog.blueprint.created".into();
        event.data = json!({"blueprintId":"bp"});
        assert_eq!(event.plan().unwrap().id, "bp");
    }
}

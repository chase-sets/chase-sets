//! The routes about Catalog items: their list, a look at one by its barcode, what a change of many
//! would do, and the commands on one. `features/catalog-items/api`.

use crate::{
    Refused, Stop,
    bulk::{Action, chosen, confirmed_ids},
    command::Commands,
    item::{About, Command, Fallback, Item, Key, Target, gtin, is_truthy},
    lines,
    queue::{Done, Work},
    sent,
    table::{Filter, Row, Table, containing, iso_utc},
    uses,
};
use chase_sets_api_mounts::{
    Answer, Body, Failed, Params, Query, coerce,
    rows::{self, Bind, unread},
};
use chase_sets_catalog_authoring_jobs_runner::{
    Candidate, Refusal,
    edit::{self, EDIT_NONE, Operation},
    extension::{Blueprint, Extension, MISSING_SIZE},
    item::{REMOVE_NONE, STREAM, removal},
};
use chase_sets_event_store::{Pool, read_stream};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use std::{collections::HashMap, sync::LazyLock};

pub const ALL: &str = "/api/catalog/items";
pub const PREVIEW: &str = "/api/catalog/items/bulk-lifecycle/preview";
pub const CONFIRM: &str = "/api/catalog/items/bulk-lifecycle/confirm";
pub const EDIT_PREVIEW: &str = "/api/catalog/items/bulk-edit/preview";
pub const EDIT_CONFIRM: &str = "/api/catalog/items/bulk-edit/confirm";
pub const REMOVAL_PREVIEW: &str = "/api/catalog/items/bulk-remove-drafts/preview";
pub const REMOVAL_CONFIRM: &str = "/api/catalog/items/bulk-remove-drafts/confirm";
pub const BY_GTIN: &str = "/api/catalog/items/gtin-lookup/{gtin}";
pub const ONE: &str = "/api/catalog/items/{id}";
pub const BLUEPRINT: &str = "/api/catalog/items/{id}/blueprint";
pub const FIELD: &str = "/api/catalog/items/{id}/fields/{fieldId}";
pub const CATEGORY: &str = "/api/catalog/items/{id}/categories/{categoryId}";
pub const METADATA: &str = "/api/catalog/items/{id}/metadata";
pub const TAGS: &str = "/api/catalog/items/{id}/tags";
pub const IMAGE_URLS: &str = "/api/catalog/items/{id}/image-urls";
pub const IMAGE_FALLBACK: &str = "/api/catalog/items/{id}/image-fallback";
pub const PRODUCT_REFERENCE: &str =
    "/api/catalog/items/{id}/external-product-references/{providerKey}/{externalKey}";
pub const ITEM_REFERENCE: &str =
    "/api/catalog/items/{id}/external-catalog-item-references/{providerKey}/{externalKey}";
pub const GTIN: &str = "/api/catalog/items/{id}/gtins/{gtin}";
pub const ARCHIVE: &str = "/api/catalog/items/{id}/archive";
pub const PUBLISH: &str = "/api/catalog/items/{id}/publish";
pub const PUBLISH_PREVIEW: &str = "/api/catalog/items/bulk-publish/preview";
pub const PUBLISH_CONFIRM: &str = "/api/catalog/items/bulk-publish/confirm";

pub const GTIN_NOT_FOUND: &str = "GTIN was not found.";

/// Items are published by a job of their own, and none is ever deprecated. Drafts are archived one at
/// a time.
pub const ACTIONS: [Action; 1] = [("archive", "active", "archived in bulk")];

pub static TABLE: Table = Table {
    name: "catalog_admin_catalog_item_list_pages AS item",
    detail: None,
    id: "catalog_item_id",
    plural: "Catalog Items",
    begin: ("publish", "published"),
    drafts_end: true,
    order: "item.title ASC",
    searched: &[],
    equal: &[
        ("item.blueprint_id", "blueprintId"),
        ("item.language_code", "language"),
    ],
    flags: &[],
    more: held,
};

/// `buildCatalogItemConditions`
fn held(filter: &mut Filter, asked: &dyn Fn(&str) -> Option<String>) {
    let either = |filter: &mut Filter, name: &str, holds: &str| match asked(name).as_deref() {
        Some("true") => filter.when(holds),
        Some("false") => filter.when(format!("NOT {holds}")),
        _ => {}
    };
    if let Some(tag) = asked("tag") {
        filter.holding("item.tags", &json!([tag]));
    }
    match asked("blueprintState").as_deref() {
        Some("missing") => filter.when("item.blueprint_id IS NULL"),
        Some("assigned") => filter.when("item.blueprint_id IS NOT NULL"),
        _ => {}
    }
    if let Some(source) = asked("source") {
        filter.with(source, |at| referred(&format!(" AND provider_key = ${at}")));
    }
    either(filter, "hasSourceReferences", &referred(""));
    either(filter, "hasImages", PICTURED);
    either(filter, "missingRequiredFields", INCOMPLETE);
    if let Some(search) = asked("search") {
        let (at, whole) = (filter.value(containing(&search)), filter.value(search));
        let like = |column: &str| format!(r"{column} ILIKE ${at} ESCAPE '\'");
        let own = ["item.title", "item.subtitle", "item.tags::text"].map(like);
        let keys = ["provider_key", "external_key"].map(like).join(" OR ");
        filter.when(format!(
            "(item.catalog_item_id = ${whole} OR {} OR {} OR {})",
            own.join(" OR "),
            described(&like("detail.description")),
            referred(&format!(" AND ({keys})"))
        ));
    }
}

/// Whether another system refers to the item or to a product of it, in a way that `only` allows.
fn referred(only: &str) -> String {
    let within =
        |table| format!("SELECT 1 FROM {table} WHERE catalog_item_id = item.catalog_item_id{only}");
    format!(
        "EXISTS ({} UNION {})",
        within("catalog_external_product_references"),
        within("catalog_external_catalog_item_references")
    )
}

/// Whether the item's own page has what `holds` asks of it.
fn described(holds: &str) -> String {
    format!(
        "EXISTS (SELECT 1 FROM catalog_admin_catalog_item_detail_pages AS detail WHERE detail.catalog_item_id = item.catalog_item_id AND {holds})"
    )
}

const PICTURED: &str = "EXISTS (SELECT 1 FROM catalog_admin_catalog_item_detail_pages AS detail WHERE detail.catalog_item_id = item.catalog_item_id AND (jsonb_array_length(detail.image_urls) > 0 OR jsonb_array_length(detail.product_asset_sets) > 0))";
/// Its Blueprint requires a Field that it has no value for.
const INCOMPLETE: &str = "EXISTS (SELECT 1 FROM catalog_admin_catalog_item_detail_pages AS detail JOIN catalog_blueprints AS blueprint ON blueprint.blueprint_id = detail.blueprint_id WHERE detail.catalog_item_id = item.catalog_item_id AND EXISTS (SELECT 1 FROM jsonb_array_elements(blueprint.field_rules) AS rule WHERE (rule->>'required')::boolean IS TRUE AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(detail.field_values) AS field_value WHERE field_value->>'fieldId' = rule->>'fieldId')))";

/// The columns are named, as the table has some that are not for a caller.
static ROWS: LazyLock<String> = LazyLock::new(|| {
    let resolved = "display_identity_resolved_at";
    let resolved = iso_utc(&format!("item.{resolved}"), resolved);
    let updated = iso_utc("item.updated_at", "updated_at");
    format!(
        "SELECT item.catalog_item_id, item.language_code, item.title_i18n, item.title, item.subtitle_i18n, item.subtitle, item.display_template_key, item.display_identity_hash, {resolved}, item.blueprint_id, item.blueprint, item.status, item.tags, {updated}, COALESCE(source_refs.source_providers, '[]'::jsonb) AS source_providers FROM {} LEFT JOIN LATERAL (SELECT jsonb_agg(DISTINCT reference.provider_key ORDER BY reference.provider_key) AS source_providers FROM (SELECT provider_key FROM catalog_external_product_references WHERE catalog_item_id = item.catalog_item_id UNION SELECT provider_key FROM catalog_external_catalog_item_references WHERE catalog_item_id = item.catalog_item_id) AS reference) AS source_refs ON true",
        TABLE.name
    )
});

pub async fn page(db: &Pool, query: &Query) -> Result<Value, Failed> {
    TABLE.page_of(db, query, &ROWS).await
}

/// `getCatalogItemByGtin`: None too for what is no barcode.
pub async fn by_gtin(db: &Pool, written: &str) -> Result<Option<Row>, Failed> {
    let Some(gtin) = gtin(written) else {
        return Ok(None);
    };
    let updated = iso_utc("link.updated_at", "updated_at");
    let sql = format!(
        "SELECT link.gtin, link.catalog_item_id, link.product_form, item.title, item.subtitle, item.status, item.blueprint_id, {updated} FROM catalog_item_gtins AS link JOIN catalog_items AS item ON item.catalog_item_id = link.catalog_item_id WHERE link.gtin = $1"
    );
    Ok(rows::all(db, &sql, &[Bind::Text(&gtin)]).await?.pop())
}

/// What an edit is judged by.
const EDITED: &str = "SELECT catalog_item_id, title, blueprint_id, status, category_ids, tags FROM catalog_items WHERE catalog_item_id = ANY($1::text[])";

async fn extension(db: &Pool, from: &str, to: &str) -> Result<Option<Extension>, Stop> {
    let mut session = db.session().await?;
    let mut rules = Vec::new();
    for id in [from, to] {
        let history =
            read_stream(&mut session, &format!("catalog.blueprint-{id}"), usize::MAX).await?;
        let Some(blueprint) =
            Blueprint::read(history.iter().map(|e| (e.kind.as_str(), &e.payload)))
        else {
            return Ok(None);
        };
        rules.push(blueprint);
    }
    drop(session);
    let Some(proof) = rules[0].extension(&rules[1], from, to) else {
        return Ok(None);
    };
    let missing = rows::all(db, MISSING_SIZE, &[Bind::Text(from), Bind::Text(to)]).await?;
    Ok(Some(proof.with_sizes(missing.is_empty())))
}

/// `previewBulkEdit`
pub async fn edit_preview(db: &Pool, sent: &Value) -> Result<Value, Stop> {
    let operation = operation(sent.get("operation"))?;
    let (mode, ids) = chosen(db, &TABLE, sent, EDIT_NONE).await?;
    let asked: Vec<&str> = ids.iter().map(String::as_str).collect();
    let rows = rows::all(db, EDITED, &[Bind::Texts(&asked)]).await?;
    let seen = by_id(&rows, |row| {
        let text = |column: &str| row.get(column)?.as_str().map(str::to_owned);
        Some(edit::Row {
            title: text("title")?,
            blueprint: text("blueprint_id"),
            status: text("status")?,
            categories: row.get("category_ids")?.clone(),
            tags: row.get("tags")?.clone(),
        })
    })?;
    let mut proofs = HashMap::new();
    for row in seen.values() {
        if let Some((from, to)) = operation.change_of(&row.status, row.blueprint.as_deref())
            && !proofs.contains_key(from)
        {
            proofs.insert(from, extension(db, from, to).await?);
        }
    }
    let candidates = asked.iter().map(|id| {
        let row = seen.get(id);
        let proof = row
            .and_then(|row| proofs.get(row.blueprint.as_deref()?))
            .and_then(Option::as_ref);
        operation.candidate(id, row, proof)
    });
    let candidates = candidates.collect::<Result<_, _>>().map_err(|_| unread())?;
    let mut told = previewed(mode, &ids, candidates);
    told["action"] = operation.action().into();
    if matches!(operation, Operation::AssignBlueprint(_))
        && seen.values().any(|row| row.status == "active")
    {
        told["warning"] = "You can't undo a blueprint change on a published item.".into();
    }
    Ok(told)
}

fn by_id<'a, T>(
    rows: &'a [Row],
    read: impl Fn(&'a Row) -> Option<T>,
) -> Result<HashMap<&'a str, T>, Failed> {
    let rows = rows.iter();
    let rows = rows.map(|row| Some((row.get(TABLE.id)?.as_str()?, read(row)?)));
    rows.collect::<Option<_>>().ok_or_else(unread)
}

fn operation(sent: Option<&Value>) -> Result<Operation, Refused> {
    let edit = edit_of(sent)?;
    Operation::read(Some(&edit)).map_err(|Refusal(told)| Refused(told))
}

/// `toBulkEditOperation`: what an edit does, with only what its action needs. An id or a tag that is
/// no text is left out.
fn edit_of(sent: Option<&Value>) -> Result<Value, Refused> {
    let member = |name: &str| sent?.get(name);
    let id = |name| js::trim(member(name).and_then(Value::as_str).unwrap_or_default());
    let action = coerce::text(member("action")).unwrap_or_default();
    Ok(match action.as_str() {
        "assignBlueprint" => json!({ "action": action, "blueprintId": id("blueprintId") }),
        "assignCategory" | "removeCategory" => {
            json!({ "action": action, "categoryId": id("categoryId") })
        }
        "setTags" | "mergeTags" => {
            let tags = member("tags").and_then(Value::as_array).into_iter();
            let tags: Vec<_> = tags.flatten().filter(|tag| tag.is_string()).collect();
            json!({ "action": action, "tags": tags })
        }
        "clearTags" => json!({ "action": action }),
        _ => return Err(Refused("Unknown Catalog Item bulk edit action.".into())),
    })
}

/// An edit of many items. Whether its id or its tags will do is for the job to find out.
pub async fn edit_confirmed(db: &Pool, sent: &Value) -> Result<Work, Stop> {
    let edit = edit_of(sent.get("operation"))?;
    Ok(Work {
        kind: "catalog.authoring.items.edit".into(),
        action: coerce::text(edit.get("action")).unwrap_or_default(),
        ids: confirmed_ids(db, &TABLE, sent).await?,
        done: Done::Edit(edit),
    })
}

/// The removal of many drafts. The job tells which of them is none.
pub async fn removal_confirmed(db: &Pool, sent: &Value) -> Result<Work, Stop> {
    Ok(Work {
        kind: "catalog.authoring.items.remove-drafts".into(),
        action: "remove-drafts".into(),
        ids: chosen(db, &TABLE, sent, REMOVE_NONE).await?.1,
        done: Done::Each,
    })
}

/// `previewBulkRemoveDrafts`
pub async fn removal_preview(db: &Pool, sent: &Value) -> Result<Value, Stop> {
    let (mode, ids) = chosen(db, &TABLE, sent, REMOVE_NONE).await?;
    let asked: Vec<&str> = ids.iter().map(String::as_str).collect();
    let rows = TABLE.rows(db, &asked).await?;
    let seen = by_id(&rows, |row| {
        Some((row.get("title")?.as_str()?, row.get("status")?.as_str()?))
    })?;
    let candidates = asked.iter().map(|id| removal(id, seen.get(id).copied()));
    Ok(previewed(mode, &ids, candidates.collect()))
}

/// Whatever there is against a candidate blocks it, though a job may still try one.
pub fn previewed(mode: &str, ids: &[String], candidates: Vec<Candidate>) -> Value {
    let is_ready = |one: &Candidate| one.0.get("reason").is_none_or(Value::is_null);
    let ready = candidates.iter().filter(|one| is_ready(one)).count();
    let candidates = candidates.into_iter().map(|mut one| {
        if !is_ready(&one) {
            one.0.insert("outcome".into(), "blocked".into());
        }
        Value::Object(one.0)
    });
    json!({
        "mode": mode,
        "item_ids": ids,
        "total": ids.len(),
        "ready_count": ready,
        "blocked_count": ids.len() - ready,
        "candidates": candidates.collect::<Vec<_>>(),
    })
}

/// Which item a request changes, and how. None for a rule that is not about one.
async fn asked(
    rule: (&str, &str),
    params: &Params,
    body: Body,
) -> Result<Option<(String, Command)>, Stop> {
    let id_of = |given: Option<&str>| sent::id(given, "cat", "itemId");
    if rule == ("POST", ALL) {
        let body = sent::json(body).await?;
        let id = id_of(body.get("itemId").and_then(Value::as_str))?;
        return Ok(Some((id.clone(), Command::Create(id, About::sent(&body)?))));
    }
    let id = id_of(Some(params.get("id")))?;
    let field = || sent::id(Some(params.get("fieldId")), "fld", "fieldId");
    let text = |name: &str| {
        let text = params.get(name);
        sent::without_nul(&text.into()).map(|()| text.to_owned())
    };
    let key = || {
        Ok::<_, Refused>(Key {
            provider_key: text("providerKey")?,
            external_key: text("externalKey")?,
        })
    };
    let command = match rule {
        ("DELETE", ONE) => Command::Remove,
        ("POST", BLUEPRINT) => {
            let body = sent::json(body).await?;
            let blueprint = body.get("blueprintId").and_then(Value::as_str);
            Command::AssignBlueprint(sent::id(blueprint, "bpr", "blueprintId")?)
        }
        ("PUT", FIELD) => {
            let (body, field) = (sent::json(body).await?, field()?);
            let value = body.get("value");
            let value = value.ok_or_else(|| Refused("value is required.".into()))?;
            Command::SetField(field, sent::as_written(value))
        }
        ("DELETE", FIELD) => {
            let (body, field) = (sent::any(body).await?.unwrap_or_default(), field()?);
            let required = body.get("requiredFieldIds");
            let required = required.map(|ids| sent::ids(Some(ids), "fld", "requiredFieldIds"));
            Command::ClearField(field, required.transpose()?)
        }
        ("POST" | "DELETE", CATEGORY) => {
            let category = sent::id(Some(params.get("categoryId")), "ctg", "categoryId")?;
            match rule.0 {
                "POST" => Command::AddCategory(category),
                _ => Command::TakeCategory(category),
            }
        }
        ("PUT", METADATA) => Command::Revise(About::sent(&sent::json(body).await?)?),
        ("PUT", TAGS) => Command::SetTags(sent::texts(&sent::json(body).await?, "tags")?),
        ("PUT", IMAGE_URLS) => {
            Command::SetImages(sent::texts(&sent::json(body).await?, "imageUrls")?)
        }
        ("PUT", IMAGE_FALLBACK) => Command::SetFallback(Fallback::sent(&sent::json(body).await?)?),
        ("DELETE", IMAGE_FALLBACK) => Command::ClearFallback,
        ("PUT", PRODUCT_REFERENCE) => {
            let body = sent::any(body).await?.unwrap_or_default();
            let options = body.get("selectedOptions").and_then(Value::as_array);
            let options = options.map_or(Some(Vec::new()), |options| lines::written(options));
            let told = "Each of selectedOptions must have a dimensionId and an optionId.";
            Command::LinkProduct(key()?, options.ok_or_else(|| Refused(told.into()))?)
        }
        ("DELETE", PRODUCT_REFERENCE) => Command::Unlink(key()?, Target::Product),
        ("PUT", ITEM_REFERENCE) => Command::LinkItem(key()?),
        ("DELETE", ITEM_REFERENCE) => Command::Unlink(key()?, Target::Item),
        ("PUT", GTIN) => {
            let body = sent::any(body).await?.unwrap_or_default();
            let form = body.get("productForm").and_then(Value::as_str);
            Command::LinkGtin(text("gtin")?, form.map(str::to_owned))
        }
        ("DELETE", GTIN) => Command::UnlinkGtin(text("gtin")?),
        ("POST", ARCHIVE) => Command::Archive,
        _ => return Ok(None),
    };
    Ok(Some((id, command)))
}

/// Carries out the command behind a rule. None for a rule that is not about an item.
pub async fn command(
    commands: &Commands<'_>,
    rule: (&str, &str),
    params: &Params,
    body: Body,
) -> Result<Option<Answer>, Stop> {
    let Some((id, mut command)) = asked(rule, params, body).await? else {
        return Ok(None);
    };
    let status = match command {
        Command::Create(..) | Command::AddCategory(_) => StatusCode::CREATED,
        _ => StatusCode::OK,
    };
    let stream = format!("{STREAM}{id}");
    let seen = commands.look::<Item>(&stream).await?;
    if let Command::AssignBlueprint(to) = &command
        && let Some(item) = seen.now.as_ref().filter(|item| item.is_active())
        && let Some(from) = item.blueprint_id.as_deref().filter(|from| *from != to)
        && let Some(proof) = extension(commands.db, from, to).await?
    {
        command = Command::ExtendBlueprint(to.clone(), proof);
    }
    if let Command::ClearField(field, Some(required)) = &mut command
        && let Some(item) = seen.now.as_ref().filter(|item| item.is_active())
        && is_required(commands.db, item, field).await?
    {
        required.push(field.clone());
    }
    if matches!(command, Command::Archive) && seen.now.as_ref().is_some_and(Item::is_draft) {
        uses::none(commands.db, uses::ITEM, &id).await?;
    }
    let closes = command.closes(&id);
    let told = match (command.decide(seen.now.as_ref())?, closes) {
        (Some(event), Some(key)) => {
            commands
                .change_closing(&stream, &id, seen, event, key)
                .await?
        }
        (Some(event), None) => commands.change(&stream, &id, seen, [event]).await?,
        (None, _) => seen.answer(&id)?,
    };
    Ok(Some(Answer::new(status, told)))
}

const RULES: &str = "SELECT field_rules FROM catalog_blueprints WHERE blueprint_id = $1";

/// Whether an item in use has to have a Field, whatever its caller says of it.
async fn is_required(db: &Pool, item: &Item, field: &str) -> Result<bool, Stop> {
    let blueprint = item.blueprint_id.as_deref().unwrap_or_default();
    let row = rows::all(db, RULES, &[Bind::Text(blueprint)]).await?.pop();
    let told = "Cannot verify required fields for this active Catalog Item.";
    let row = row.ok_or_else(|| Refused(told.into()))?;
    Ok(names_required(&row["field_rules"], field))
}

fn names_required(rules: &Value, field: &str) -> bool {
    let mut rules = rules.as_array().into_iter().flatten();
    rules.any(|rule| is_truthy(&rule["required"]) && rule["fieldId"] == field)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::command::Record;

    #[test]
    fn preview_and_single_assignment_need_the_same_sizes_and_options() {
        let blueprint = |id: &str, options: Value| {
            let facts = [
                ("catalog.blueprint.created", json!({"blueprintId":id})),
                (
                    "catalog.blueprint.dimensions-set",
                    json!({"dimensionRules":[{"dimensionId":"form","allowedOptionIds":options}]}),
                ),
                ("catalog.blueprint.published", json!({})),
            ];
            Blueprint::read(facts.iter().map(|(kind, payload)| (*kind, payload))).unwrap()
        };
        let old = blueprint("a", json!(["raw", "graded"]));
        let next = blueprint("b", json!(["raw", "graded", "wrapped"]));
        let proof = old.extension(&next, "a", "b").unwrap();
        let row = edit::Row {
            title: "Promo".into(),
            blueprint: Some("a".into()),
            status: "active".into(),
            categories: json!([]),
            tags: json!([]),
        };
        let item = Item::after(None, "catalog.catalog-item.created", &json!({"itemId":"i"}));
        let item = Item::after(
            item,
            "catalog.catalog-item.published",
            &json!({"blueprintId":"a"}),
        );
        for covered in [false, true] {
            let proof = proof.clone().with_sizes(covered);
            let candidate = Operation::AssignBlueprint("b".into())
                .candidate("i", Some(&row), Some(&proof))
                .unwrap();
            let preview = previewed("ids", &["i".into()], vec![candidate]);
            assert_eq!(preview["ready_count"], usize::from(covered));
            let answer = Command::ExtendBlueprint("b".into(), proof).decide(item.as_ref());
            if covered {
                assert_eq!(
                    answer.unwrap().unwrap(),
                    (
                        "catalog.catalog-item.blueprint-assigned",
                        json!({"blueprintId":"b"})
                    )
                );
            } else {
                assert_eq!(
                    answer.unwrap_err().0,
                    chase_sets_catalog_authoring_jobs_runner::extension::SIZES
                );
            }
        }
    }

    fn read(sent: Value) -> Result<Operation, String> {
        operation(Some(&sent)).map_err(|refused| refused.0)
    }

    #[test]
    fn a_rule_requires_a_field_however_it_says_so() {
        let requires = |required: Value| {
            let rules =
                json!([{ "fieldId": "fld_2" }, { "fieldId": "fld_1", "required": required }]);
            assert!(!names_required(&rules, "fld_2"));
            names_required(&rules, "fld_1")
        };
        for required in [json!(true), json!("true"), json!(1)] {
            assert!(requires(required));
        }
        for required in [json!(false), json!(null), json!(""), json!(0)] {
            assert!(!requires(required));
        }
        assert!(!names_required(&json!(null), "fld_1"));
    }

    #[test]
    fn an_edit_is_read_with_what_it_needs_alone() {
        assert_eq!(
            read(json!({ "action": "assignBlueprint", "blueprintId": " bpr_1 ", "tags": 7 })),
            Ok(Operation::AssignBlueprint("bpr_1".into()))
        );
        assert_eq!(
            read(json!({ "action": ["mergeTags"], "tags": [" b", 7, null, "a", "b"] })),
            Ok(Operation::MergeTags(vec!["a".into(), "b".into()]))
        );
        assert_eq!(
            read(json!({ "action": "clearTags" })),
            Ok(Operation::ClearTags)
        );
        let unknown = "Unknown Catalog Item bulk edit action.";
        for (sent, told) in [
            (json!(null), unknown),
            (json!([]), unknown),
            (json!({ "action": "publish" }), unknown),
            (json!({ "action": { "a": 1 } }), unknown),
            (
                json!({ "action": "assignBlueprint", "blueprintId": 7 }),
                "Bulk blueprint assignment requires a blueprint ID.",
            ),
            (
                json!({ "action": "removeCategory", "blueprintId": "bpr_1" }),
                "Bulk category edits require a category ID.",
            ),
            (
                json!({ "action": "setTags", "tags": "a" }),
                "Bulk tag edits require at least one tag.",
            ),
        ] {
            assert_eq!(read(sent.clone()).unwrap_err(), told, "{sent}");
        }
        assert_eq!(operation(None).unwrap_err().0, unknown);
    }

    #[test]
    fn what_cannot_be_done_is_told_before_there_is_a_job() {
        let ids = ["cat_1", "cat_2", "cat_3"].map(str::to_owned);
        let rows = [Some(("One", "draft")), Some(("Two", "active")), None];
        let candidates = ids.iter().zip(rows).map(|(id, row)| removal(id, row));
        let told = previewed("ids", &ids, candidates.collect());
        assert_eq!(
            told.to_string(),
            r#"{"mode":"ids","item_ids":["cat_1","cat_2","cat_3"],"total":3,"ready_count":1,"blocked_count":2,"candidates":[{"catalog_item_id":"cat_1","title":"One","status":"draft","outcome":"ready","reason":null},{"catalog_item_id":"cat_2","title":"Two","status":"active","outcome":"blocked","reason":"Only draft items can be removed."},{"catalog_item_id":"cat_3","title":"cat_3","status":"missing","outcome":"blocked","reason":"Catalog Item was not found."}]}"#
        );
    }
}

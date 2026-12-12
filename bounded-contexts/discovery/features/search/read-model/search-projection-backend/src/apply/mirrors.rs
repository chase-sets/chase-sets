use super::{Applied, Pass, Transaction, sql};
use crate::{ItemWrite, Plan, Status, Write, document::content_text, localized::stringify};
use serde_json::{Value, json};

fn status(s: &Status) -> &'static str {
    match s {
        Status::Active => "active",
        Status::Deprecated => "deprecated",
        Status::Archived => "archived",
    }
}

macro_rules! binds {
    ($($value:expr),+ $(,)?) => {vec![$(json!($value)),+]};
}

fn item_write(id: &str, at: &str, w: &ItemWrite) -> (&'static str, Vec<Value>) {
    match w {
        ItemWrite::Create {
            language,
            slug,
            title,
            subtitle,
            description,
        } => (
            sql::CREATE_ITEM,
            binds![
                id,
                slug,
                language,
                stringify(&title.map),
                title.resolved,
                subtitle.as_ref().map(|v| &v.map),
                subtitle.as_ref().map(|v| &v.resolved),
                stringify(&description.map),
                description.resolved,
                "draft",
                at
            ],
        ),
        ItemWrite::Display {
            language,
            slug,
            title,
            subtitle,
            badges,
        } => (
            sql::DISPLAY,
            binds![
                id,
                slug,
                language,
                stringify(&title.map),
                title.resolved,
                subtitle.as_ref().map(|v| stringify(&v.map)),
                subtitle.as_ref().map(|v| &v.resolved),
                stringify(&json!(badges)),
                at
            ],
        ),
        ItemWrite::Aliases { language, aliases } if aliases.is_empty() => {
            (sql::DROP_ALIASES, binds![id, language, at])
        }
        ItemWrite::Aliases { language, aliases } => (
            sql::ALIASES,
            binds![id, language, stringify(&json!(aliases)), at],
        ),
        ItemWrite::Description(t) => (
            sql::DESCRIPTION,
            binds![stringify(&t.map), t.resolved, at, id],
        ),
        ItemWrite::Blueprint(bp) => (sql::ASSIGN_BLUEPRINT, binds![bp, at, id]),
        ItemWrite::ReplaceField { field_id, value } => {
            let mut element = json!({"fieldId":field_id});
            if let Some(value) = value {
                element["value"] = value.clone();
            }
            (
                sql::SET_FIELD,
                binds![field_id, stringify(&element), at, id],
            )
        }
        ItemWrite::ClearField(field) => (sql::CLEAR_FIELD, binds![field, at, id]),
        ItemWrite::AppendUniqueCategory(c) => (sql::ASSIGN, binds![stringify(&json!(c)), at, id]),
        ItemWrite::RemoveCategory(c) => (sql::REMOVE, binds![stringify(&json!(c)), at, id]),
        ItemWrite::Status(s) => (sql::ITEM_STATUS, binds![status(s), at, id]),
        ItemWrite::Tags(tags) => (sql::TAGS, binds![stringify(&json!(tags)), at, id]),
        ItemWrite::ImageUrls(urls) => (sql::IMAGES, binds![stringify(&json!(urls)), at, id]),
        ItemWrite::ProductAssetSets(sets) => (sql::ASSETS, binds![stringify(&json!(sets)), at, id]),
        ItemWrite::ImageFallback(fallback) => (sql::FALLBACK, binds![fallback, at, id]),
    }
}

impl<T: Transaction> Pass<'_, T> {
    pub(super) fn mutate(&mut self, p: &Plan) -> Applied<T> {
        let id = &p.id;
        let at = &p.recorded_at;
        let previous = match &p.write {
            Write::Item(ItemWrite::Display { .. }) => Some(sql::ITEM_SLUG),
            Write::ReviseReference(_) => Some(sql::REFERENCE_SLUG),
            Write::UpsertCategory { revision: true, .. } => Some(sql::CATEGORY_SLUG),
            _ => None,
        }
        .map(|sql| self.query(sql, &[json!(id)]))
        .transpose()?;
        let (sql, values) = match &p.write {
            Write::Item(w) => item_write(id, at, w),
            Write::ReplaceContents { product_id, lines } => {
                self.query(sql::DELETE_LINES, &[json!(id), json!(product_id)])?;
                for line in lines {
                    let text = content_text(self.item(&line.contained_item)?.as_ref());
                    self.query(
                        sql::LINE,
                        &binds![
                            line.line_id,
                            line.container_item,
                            line.container_product,
                            line.contained_item,
                            line.contained_product,
                            line.content_type,
                            line.weight,
                            text.content_search_text,
                            text.content_search_text_simple,
                            at
                        ],
                    )?;
                }
                return Ok(());
            }
            Write::CreateBlueprint(name) | Write::ReviseBlueprint(name) => {
                (sql::BLUEPRINT, binds![id, name, at])
            }
            Write::ReplaceDimensions(rules) => {
                self.query(sql::DELETE_RULES, &[json!(id)])?;
                for r in rules {
                    self.query(
                        sql::RULE,
                        &binds![
                            id,
                            r.dimension_id,
                            r.required,
                            stringify(&json!(r.allowed_option_ids)),
                            stringify(&json!(r.applies_when)),
                            r.display_order,
                            at
                        ],
                    )?;
                }
                return Ok(());
            }
            Write::UpsertField {
                key,
                name,
                value_type,
                filterable,
                searchable,
                sortable,
            } => (
                sql::FIELD,
                binds![
                    id, key, name, value_type, filterable, searchable, sortable, at
                ],
            ),
            Write::CreateReference(r) | Write::ReviseReference(r) => {
                let mut v = binds![
                    id,
                    r.type_key,
                    r.key,
                    r.slug,
                    r.name,
                    stringify(&r.attributes),
                    stringify(&json!(r.relationships))
                ];
                let sql = if matches!(p.write, Write::CreateReference(_)) {
                    v.push(json!("draft"));
                    sql::CREATE_REFERENCE
                } else {
                    sql::REVISE_REFERENCE
                };
                v.push(json!(at));
                (sql, v)
            }
            Write::ReferenceStatus(s) => (sql::REFERENCE_STATUS, binds![status(s), at, id]),
            Write::UpsertDimension { name, value_kind } => {
                (sql::DIMENSION, binds![id, name, value_kind, at])
            }
            Write::UpsertOption {
                option_id,
                code,
                label,
                display_order,
                numeric_value,
                status,
            } => (
                sql::OPTION,
                binds![
                    option_id,
                    id,
                    code,
                    label,
                    display_order,
                    numeric_value,
                    status,
                    at
                ],
            ),
            Write::ReorderOptions(orders) => {
                for o in orders {
                    self.query(sql::REORDER, &binds![o.display_order, at, id, o.option_id])?;
                }
                return Ok(());
            }
            Write::UpsertCategory {
                name,
                slug,
                position,
                ..
            } => (
                sql::CATEGORY,
                binds![id, slug, name, "draft", position.to_string(), at],
            ),
            Write::CategoryStatus {
                status: s,
                position,
            } => (
                sql::CATEGORY_STATUS,
                binds![id, status(s), position.to_string(), at],
            ),
        };
        let result = self.query(sql, &values)?;
        let slug = previous
            .as_ref()
            .and_then(|r| r.rows.first())
            .and_then(|row| row["slug"].as_str());
        if let Some(r) = p.redirect(slug, result.count > 0) {
            self.query(
                sql::REDIRECT,
                &binds![
                    r.entity_kind,
                    r.previous_slug,
                    r.entity_id,
                    r.next_slug,
                    r.updated_at
                ],
            )?;
        }
        Ok(())
    }
}

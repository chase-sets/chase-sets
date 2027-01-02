use super::{Applied, Error, Pass, Transaction, sql};
use crate::{ItemWrite, Plan, Status, Write, document::content_text, localized::stringify};
use serde_json::{Value, json};

named_row! {
    pub struct Previous {
        pub slug: String,
    }
}

// Use the same JSON number as a JavaScript bind dictionary, including -0 and
// integral doubles. A manually constructed non-finite plan must not bind null.
pub(super) fn js_number<E>(value: f64) -> Result<Value, Error<E>> {
    serde_json::from_str(ryu_js::Buffer::new().format(value)).map_err(|_| Error::InvalidNumber)
}

impl Status {
    pub(super) fn as_str(&self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Deprecated => "deprecated",
            Self::Archived => "archived",
        }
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
        ItemWrite::Status(s) => (sql::ITEM_STATUS, binds![s.as_str(), at, id]),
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
        .map(|sql| self.rows::<Previous>(sql, json!(id)))
        .transpose()?
        .and_then(|rows| rows.into_iter().next());
        let (sql, values) = match &p.write {
            Write::Item(w) => item_write(id, at, w),
            Write::ReplaceContents { product_id, lines } => {
                self.send(sql::DELETE_LINES, &[json!(id), json!(product_id)])?;
                for line in lines {
                    let text = content_text(self.item(&line.contained_item)?.as_ref())
                        .map_err(Error::Content)?;
                    self.send(
                        sql::LINE,
                        &[
                            json!(line.line_id),
                            json!(line.container_item),
                            json!(line.container_product),
                            json!(line.contained_item),
                            json!(line.contained_product),
                            json!(line.content_type),
                            js_number(line.weight)?,
                            json!(text.content_search_text),
                            json!(text.content_search_text_simple),
                            json!(at),
                        ],
                    )?;
                }
                return Ok(());
            }
            Write::CreateBlueprint(name) | Write::ReviseBlueprint(name) => {
                (sql::BLUEPRINT, binds![id, name, at])
            }
            Write::ReplaceDimensions(rules) => {
                self.send(sql::DELETE_RULES, &[json!(id)])?;
                for r in rules {
                    self.send(
                        sql::RULE,
                        &[
                            json!(id),
                            json!(r.dimension_id),
                            json!(r.required),
                            json!(stringify(&json!(r.allowed_option_ids))),
                            json!(stringify(&json!(r.applies_when))),
                            json!(r.display_order),
                            json!(at),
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
            Write::ReferenceStatus(s) => (sql::REFERENCE_STATUS, binds![s.as_str(), at, id]),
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
                applies_when,
            } => {
                let mut v = binds![
                    option_id,
                    id,
                    code,
                    label,
                    display_order,
                    numeric_value.map(js_number).transpose()?,
                    status,
                    at
                ];
                let sql = match applies_when {
                    None => sql::OPTION,
                    Some(clauses) => {
                        v.push(json!(stringify(clauses)));
                        sql::OPTION_WITH_APPLICABILITY
                    }
                };
                (sql, v)
            }
            Write::ReorderOptions(orders) => {
                for o in orders {
                    self.send(
                        sql::REORDER,
                        &[
                            json!(o.display_order),
                            json!(at),
                            json!(id),
                            json!(o.option_id),
                        ],
                    )?;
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
                binds![id, s.as_str(), position.to_string(), at],
            ),
        };
        let slug = previous.as_ref().map(|row| row.slug.as_str());
        // Whether the write applied decides only about a redirect.
        let applied = if p.redirect(slug, true).is_some() {
            self.query(sql, &values)?.count > 0
        } else {
            self.send(sql, &values)?;
            false
        };
        if let Some(r) = p.redirect(slug, applied) {
            self.send(
                sql::REDIRECT,
                &[
                    json!(r.entity_kind),
                    json!(r.previous_slug),
                    json!(r.entity_id),
                    json!(r.next_slug),
                    json!(r.updated_at),
                ],
            )?;
        }
        Ok(())
    }
}

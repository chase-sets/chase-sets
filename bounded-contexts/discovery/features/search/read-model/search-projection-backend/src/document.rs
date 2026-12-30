//! Inputs are rows from one refresh, not an event or a cross-item cache.

use indexmap::IndexSet;
use serde_json::{Value, json};

use crate::{
    Text, aliases,
    embedding::{self, Source},
    envelope::Decoded,
    fields,
    localized::{stringify, translations},
    search_text::{fold, join, simple, terms, unique},
};
pub use crate::{
    fields::{DimensionOption, FieldRow, FieldValue},
    references::ReferenceRow,
};

named_row! {
    pub struct ItemRow {
        pub catalog_item_id: String,
        pub slug: String,
        pub language_code: String,
        pub title_i18n: Value,
        pub title: String,
        pub subtitle_i18n: Value,
        // The column is required even when SQL returned null.
        #[serde(deserialize_with = "serde::Deserialize::deserialize")]
        pub subtitle: Option<String>,
        pub display_badges: Vec<Value>,
        pub description_i18n: Value,
        pub description: String,
        #[serde(deserialize_with = "serde::Deserialize::deserialize")]
        pub blueprint_id: Option<String>,
        pub status: String,
        pub field_values: Vec<FieldValue>,
        pub category_ids: Vec<String>,
        pub tags: Vec<String>,
        pub image_urls: Vec<String>,
        pub product_asset_sets: Vec<Value>,
        pub image_fallback: Value,
        pub resolved_aliases: Value,
        pub updated_at: String,
    }
}

named_row! {
    pub struct Blueprint {
        pub id: String,
        pub name: String,
    }
}

named_row! {
    pub struct ActiveCategory {
        pub category_id: String,
        pub name: String,
        pub slug: String,
    }
}

named_row! {
    /// Supply active dimension options in the order returned by the blueprint rule join.
    #[derive(Default)]
    pub struct Mirrors {
        pub blueprints: Vec<Blueprint>,
        pub categories: Vec<ActiveCategory>,
        pub fields: Vec<FieldRow>,
        pub references: Vec<ReferenceRow>,
        pub dimensions: Vec<DimensionOption>,
    }
}

named_row! {
    #[derive(Default)]
    pub struct ContentText {
        pub content_search_text: String,
        pub content_search_text_simple: String,
    }
}

fn localized(map: &Value) -> Decoded<impl Iterator<Item = &str>> {
    Ok(translations(map)?.into_iter().filter_map(Value::as_str))
}

/// Both upsert and contained-item refresh bind this pair; line weight is
/// stored separately and never multiplies a container's document tokens.
pub fn content_text(item: Option<&ItemRow>) -> Decoded<ContentText> {
    let Some(item) = item.filter(|i| i.status == "active") else {
        return Ok(ContentText::default());
    };
    let text = unique(
        [
            item.title.as_str(),
            item.subtitle.as_deref().unwrap_or_default(),
        ]
        .into_iter()
        .chain(localized(&item.title_i18n)?)
        .chain(localized(&item.subtitle_i18n)?),
    );
    let english = fold(&text);
    Ok(ContentText {
        content_search_text_simple: simple(&english),
        content_search_text: english,
    })
}

/// JSON binds are already serialized. Direct scalar binds (including the
/// timestamp guard) borrow the exact source row, never the current clock.
pub struct Document<'a> {
    pub item: &'a ItemRow,
    pub title_i18n: String,
    pub subtitle_i18n: Option<String>,
    pub display_badges: String,
    pub description_i18n: String,
    pub blueprint_name: Option<&'a str>,
    pub category_repair: Option<String>,
    pub category_names: String,
    pub category_slugs: String,
    pub tags: String,
    pub field_values_text: String,
    pub field_filter_values: String,
    pub reference_filter_values: String,
    pub dimension_filter_values: String,
    pub image_urls: String,
    pub product_asset_sets: String,
    pub image_fallback: Option<String>,
    pub set_code: Option<String>,
    pub card_number: Option<String>,
    /// A, B, C, D, before PostgreSQL's to_tsvector and setweight.
    pub english: [String; 4],
    pub simple: [String; 4],
    pub embedded_text_hash: String,
    /// Replace only if the guarded upsert applied.
    pub identity_terms: Vec<String>,
}

fn translation(map: &Value, fallback: &str) -> String {
    if map.is_null() {
        stringify(&Text::plain(fallback.into()).map)
    } else {
        stringify(map)
    }
}

impl Mirrors {
    /// None means the caller must use the missing/archived deletion path.
    pub fn document<'a>(
        &'a self,
        item: Option<&'a ItemRow>,
        contents: &[ContentText],
        aliases_enabled: bool,
    ) -> Decoded<Option<Document<'a>>> {
        let Some(i) = item.filter(|i| i.status != "archived") else {
            return Ok(None);
        };
        let ids: IndexSet<_> = i.category_ids.iter().map(String::as_str).collect();
        let category_repair = (i.category_ids.len() != ids.len())
            .then(|| stringify(&json!(ids.iter().collect::<Vec<_>>())));
        let (names, slugs): (Vec<_>, Vec<_>) = ids
            .iter()
            .filter_map(|id| self.categories.iter().find(|c| c.category_id == *id))
            .map(|c| (c.name.as_str(), c.slug.as_str()))
            .unzip();
        let bp = i.blueprint_id.as_deref().filter(|s| !s.is_empty());
        let blueprint_name = bp
            .and_then(|id| self.blueprints.iter().find(|b| b.id == id))
            .map(|b| b.name.as_str());
        let dimensions = if bp.is_some() {
            self.dimensions
                .iter()
                .map(DimensionOption::filter)
                .collect::<Decoded<Vec<_>>>()?
        } else {
            vec![]
        };
        let fields = fields::build(&i.field_values, &self.fields, &self.references)?;
        let localized = localized(&i.title_i18n)?
            .chain(localized(&i.subtitle_i18n)?)
            .chain(localized(&i.description_i18n)?)
            .collect::<Vec<_>>()
            .join(" ");
        let body = std::iter::once(localized.as_str())
            .chain(i.tags.iter().map(String::as_str))
            .chain([fields.text.as_str(), blueprint_name.unwrap_or_default()])
            .chain(names.iter().copied())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        let aliases = aliases::collect(&i.resolved_aliases, aliases_enabled)?;
        let subtitle = i.subtitle.as_deref().unwrap_or_default();
        let base = [i.title.as_str(), subtitle, &body, &i.description];
        let weighted: [String; 4] =
            std::array::from_fn(|idx| join([base[idx], &aliases.buckets[idx]]));
        let mut english = weighted.each_ref().map(|s| fold(s));
        let mut simple = weighted.each_ref().map(|s| simple(s));
        let english_contents = unique(contents.iter().map(|c| c.content_search_text.as_str()));
        let simple_contents = unique(
            contents
                .iter()
                .map(|c| c.content_search_text_simple.as_str()),
        );
        english[3] = join([english[3].as_str(), &english_contents]);
        simple[3] = join([simple[3].as_str(), &simple_contents]);
        let identity_terms = if i.status == "active" {
            terms(
                &[i.title.as_str(), subtitle]
                    .into_iter()
                    .chain(aliases.identity)
                    .collect::<Vec<_>>()
                    .join(" "),
            )
        } else {
            vec![]
        };
        let embedded = embedding::document(&Source {
            title_i18n: &i.title_i18n,
            title: &i.title,
            subtitle_i18n: &i.subtitle_i18n,
            subtitle,
            description_i18n: &i.description_i18n,
            description: &i.description,
            resolved_aliases: &i.resolved_aliases,
            categories: &names,
            fields: &fields.text,
        });
        Ok(Some(Document {
            item: i,
            title_i18n: translation(&i.title_i18n, &i.title),
            subtitle_i18n: (!i.subtitle_i18n.is_null()).then(|| stringify(&i.subtitle_i18n)),
            display_badges: stringify(&json!(i.display_badges)),
            description_i18n: translation(&i.description_i18n, &i.description),
            blueprint_name,
            category_repair,
            category_names: stringify(&json!(names)),
            category_slugs: stringify(&json!(slugs)),
            tags: stringify(&json!(i.tags)),
            embedded_text_hash: embedded.hash,
            field_values_text: fields.text,
            field_filter_values: format!("[{}]", fields.filters.join(",")),
            reference_filter_values: stringify(&json!(fields.references)),
            dimension_filter_values: stringify(&json!(dimensions)),
            image_urls: stringify(&json!(i.image_urls)),
            product_asset_sets: stringify(&json!(i.product_asset_sets)),
            image_fallback: (!i.image_fallback.is_null()).then(|| stringify(&i.image_fallback)),
            set_code: fields.set_code,
            card_number: fields.card_number,
            english,
            simple,
            identity_terms,
        }))
    }
}

#[cfg(test)]
#[path = "document_tests.rs"]
mod tests;

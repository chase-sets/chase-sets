//! Catalog planning, documents and search writes on a caller-owned transaction.

// The derived struct decoder accepts positional arrays. Keep it private
// so every entry point (including Row::deserialize) requires a JSON object.
macro_rules! named_row {
    ($(#[$attr:meta])* pub struct $row:ident {
        $($(#[$option:meta])* pub $field:ident: $ty:ty,)*
    }) => {
        $(#[$attr])*
        pub struct $row {
            $(pub $field: $ty,)*
        }

        impl<'de> serde::Deserialize<'de> for $row {
            fn deserialize<D: serde::Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
                #[derive(serde::Deserialize)]
                struct Fields {
                    $($(#[$option])* $field: $ty,)*
                }

                let fields = serde_json::Map::<String, serde_json::Value>::deserialize(input)?;
                let row = Fields::deserialize(serde_json::Value::Object(fields))
                    .map_err(serde::de::Error::custom)?;
                Ok(Self { $($field: row.$field,)* })
            }
        }
    };
}

mod aliases;
pub mod apply;
mod contents;
pub mod document;
pub mod embedding;
mod envelope;
mod fields;
mod items;
mod localized;
mod references;
pub mod run;
mod search_text;
mod structures;

pub use contents::ContentLine;
pub use envelope::{CatalogTransportEvent, DecodeError};
pub use items::ItemWrite;
pub use localized::{Text, js_string};
pub use structures::{DimensionRule, OptionOrder, Reference};

#[derive(Debug, PartialEq)]
pub struct Plan {
    /// Mirror identity, or the container item for a contents replacement.
    pub id: String,
    pub recorded_at: String,
    pub write: Write,
}

#[derive(Debug, PartialEq)]
pub enum Status {
    Active,
    Deprecated,
    Archived,
}

#[derive(Debug, PartialEq)]
pub enum Write {
    Item(ItemWrite),
    ReplaceContents {
        product_id: Option<String>,
        lines: Vec<ContentLine>,
    },
    CreateBlueprint(String),
    ReviseBlueprint(String),
    ReplaceDimensions(Vec<DimensionRule>),
    UpsertField {
        key: String,
        name: String,
        value_type: String,
        filterable: bool,
        searchable: bool,
        sortable: bool,
    },
    CreateReference(Reference),
    ReviseReference(Reference),
    ReferenceStatus(Status),
    UpsertDimension {
        name: String,
        value_kind: String,
    },
    UpsertOption {
        option_id: String,
        code: String,
        label: String,
        display_order: i32,
        numeric_value: Option<f64>,
        status: String,
        /// None keeps what is stored.
        applies_when: Option<serde_json::Value>,
    },
    ReorderOptions(Vec<OptionOrder>),
    /// Both upserts insert draft and preserve existing status on conflict.
    /// All category mutations require last_global_position <= position.
    UpsertCategory {
        name: String,
        slug: String,
        position: i64,
        revision: bool,
    },
    CategoryStatus {
        status: Status,
        position: i64,
    },
}

#[derive(Debug, PartialEq)]
pub enum Refresh {
    None,
    Item,
    ItemAndContainingProducts,
    Blueprint,
    Field,
    ReferenceGraph,
    Dimension,
    Category,
}

#[derive(Debug, PartialEq)]
pub struct Redirect<'a> {
    pub entity_kind: &'static str,
    pub entity_id: &'a str,
    pub previous_slug: &'a str,
    pub next_slug: &'a str,
    pub updated_at: &'a str,
}

impl Plan {
    /// Scope of the subsequent refresh anchored at self.id, even if a
    /// category write was stale. Resolving actual fan-out belongs to apply.
    pub fn refresh(&self) -> Refresh {
        match &self.write {
            Write::Item(
                ItemWrite::Create { .. } | ItemWrite::Display { .. } | ItemWrite::Status(_),
            ) => Refresh::ItemAndContainingProducts,
            Write::Item(_) | Write::ReplaceContents { .. } => Refresh::Item,
            Write::CreateBlueprint(_)
            | Write::UpsertCategory {
                revision: false, ..
            } => Refresh::None,
            Write::ReviseBlueprint(_) | Write::ReplaceDimensions(_) => Refresh::Blueprint,
            Write::UpsertField { .. } => Refresh::Field,
            Write::CreateReference(_) | Write::ReviseReference(_) | Write::ReferenceStatus(_) => {
                Refresh::ReferenceGraph
            }
            Write::UpsertDimension { .. }
            | Write::UpsertOption { .. }
            | Write::ReorderOptions(_) => Refresh::Dimension,
            Write::UpsertCategory { .. } | Write::CategoryStatus { .. } => Refresh::Category,
        }
    }

    /// Compare the pre-write slug; only the category handler gates on row count.
    pub fn redirect<'a>(
        &'a self,
        previous: Option<&'a str>,
        applied: bool,
    ) -> Option<Redirect<'a>> {
        let (entity_kind, next) = match &self.write {
            Write::Item(ItemWrite::Display { slug, .. }) => ("item", slug),
            Write::ReviseReference(reference) => ("reference-record", &reference.slug),
            Write::UpsertCategory {
                revision: true,
                slug,
                ..
            } if applied => ("category", slug),
            _ => return None,
        };
        Some(Redirect {
            entity_kind,
            entity_id: &self.id,
            previous_slug: previous.filter(|s| !s.is_empty() && *s != next)?,
            next_slug: next,
            updated_at: &self.recorded_at,
        })
    }
}

#[cfg(test)]
mod tests;

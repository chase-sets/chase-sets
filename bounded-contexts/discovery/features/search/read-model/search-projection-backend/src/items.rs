use chase_sets_discovery_projection_slugs::create_marketplace_slug;
use serde_json::Value;

use crate::{
    CatalogTransportEvent, DecodeError, Status, Text,
    envelope::{Decoded, array, defaulted, optional, text, truthy},
    localized::trim_subtitle,
};

#[derive(Debug, PartialEq)]
pub enum ItemWrite {
    /// Insert draft; update the supplied display and description, not status.
    Create {
        language: String,
        slug: String,
        title: Text,
        subtitle: Option<Text>,
        description: Text,
    },
    Display {
        language: String,
        slug: String,
        title: Text,
        subtitle: Option<Text>,
        badges: Vec<Value>,
    },
    /// An empty list removes just this language.
    Aliases {
        language: String,
        aliases: Vec<Value>,
    },
    Description(Text),
    Blueprint(String),
    /// Remove matches, then append. None omits the value key; Some(Null) retains it.
    ReplaceField {
        field_id: String,
        value: Option<Value>,
    },
    ClearField(String),
    AppendUniqueCategory(String),
    RemoveCategory(String),
    Status(Status),
    Tags(Vec<String>),
    ImageUrls(Vec<String>),
    ProductAssetSets(Vec<Value>),
    ImageFallback(Option<Value>),
}

fn strings(data: &Value, field: &'static str) -> Decoded<Vec<String>> {
    let invalid = || DecodeError::InvalidPayload(field);
    data[field]
        .as_array()
        .ok_or_else(invalid)?
        .iter()
        .map(|v| v.as_str().map(String::from).ok_or_else(invalid))
        .collect()
}

pub(crate) fn plan(event: &CatalogTransportEvent) -> Decoded<(&str, ItemWrite)> {
    let data = &event.data;
    let kind = event.event_type.as_str();
    let id = match kind {
        "catalog.catalog-item.created" => text(data, "itemId")?,
        "catalog.catalog-item.display-identity-resolved"
        | "catalog.catalog-item.aliases-resolved" => text(data, "catalogItemId")?,
        _ => event.stream_id("catalog.item-")?,
    };
    let write = match kind {
        "catalog.catalog-item.created" => {
            let title = Text::decode(&data["title"])?;
            let subtitle = truthy(&data["subtitle"])
                .then(|| Text::decode(&data["subtitle"]))
                .transpose()?;
            ItemWrite::Create {
                language: defaulted(data, "languageCode", "en")?,
                slug: create_marketplace_slug(
                    &[
                        Some(&title.resolved),
                        subtitle.as_ref().map(|s| s.resolved.as_str()),
                    ],
                    id,
                ),
                title,
                subtitle,
                description: Text::decode(&data["description"])?,
            }
        }
        "catalog.catalog-item.display-identity-resolved" => {
            let title = text(data, "title")?;
            let subtitle = optional(data, "subtitle")?;
            let subtitle = subtitle
                .as_deref()
                .map(trim_subtitle)
                .filter(|s| !s.is_empty());
            ItemWrite::Display {
                language: defaulted(data, "languageCode", "en")?,
                slug: create_marketplace_slug(&[Some(title), subtitle], id),
                title: Text::plain(title.into()),
                subtitle: subtitle.map(|s| Text::plain(s.into())),
                badges: array(&data["badges"]).to_vec(),
            }
        }
        "catalog.catalog-item.aliases-resolved" => ItemWrite::Aliases {
            language: text(data, "aliasLanguageCode")?.into(),
            aliases: array(&data["aliases"]).to_vec(),
        },
        "catalog.catalog-item.blueprint-assigned" => {
            ItemWrite::Blueprint(text(data, "blueprintId")?.into())
        }
        "catalog.catalog-item.field-value-set" => ItemWrite::ReplaceField {
            field_id: text(data, "fieldId")?.into(),
            value: data.get("value").cloned(),
        },
        "catalog.catalog-item.field-value-cleared" => {
            ItemWrite::ClearField(text(data, "fieldId")?.into())
        }
        "catalog.catalog-item.category-assigned" => {
            ItemWrite::AppendUniqueCategory(text(data, "categoryId")?.into())
        }
        "catalog.catalog-item.category-removed" => {
            ItemWrite::RemoveCategory(text(data, "categoryId")?.into())
        }
        "catalog.catalog-item.published" => ItemWrite::Status(Status::Active),
        "catalog.catalog-item.retired" | "catalog.catalog-item.archived" => {
            ItemWrite::Status(Status::Archived)
        }
        "catalog.catalog-item.metadata-revised" => {
            ItemWrite::Description(Text::decode(&data["description"])?)
        }
        "catalog.catalog-item.tags-set" => ItemWrite::Tags(strings(data, "tags")?),
        "catalog.catalog-item.image-urls-set" => ItemWrite::ImageUrls(strings(data, "imageUrls")?),
        "catalog.catalog-item.product-asset-sets-set" => {
            ItemWrite::ProductAssetSets(array(&data["productAssetSets"]).to_vec())
        }
        "catalog.catalog-item.image-fallback-set" => {
            let fallback = data
                .get("imageFallback")
                .filter(|v| v.is_object())
                .ok_or(DecodeError::InvalidPayload("imageFallback"))?;
            ItemWrite::ImageFallback(Some(fallback.clone()))
        }
        "catalog.catalog-item.image-fallback-cleared" => ItemWrite::ImageFallback(None),
        _ => return Err(DecodeError::UnknownEvent),
    };
    Ok((id, write))
}

use serde_json::Value;

use crate::{
    DecodeError::InvalidPayload,
    Write,
    envelope::{Decoded, text, truthy},
};

#[derive(Debug, PartialEq)]
pub struct ContentLine {
    pub line_id: String,
    pub container_item: String,
    pub container_product: Option<String>,
    pub contained_item: String,
    pub contained_product: Option<String>,
    pub content_type: String,
    pub weight: f64,
}

fn product(data: &Value, field: &'static str) -> Decoded<Option<String>> {
    match data.get(field) {
        Some(Value::Null) => Ok(None),
        Some(Value::String(id)) => Ok(Some(id.clone())),
        _ => Err(InvalidPayload(field)),
    }
}

pub(crate) fn plan(data: &Value) -> Decoded<(&str, Write)> {
    let id = text(data, "containerCatalogItemId")?;
    let product_id = product(data, "containerProductId")?;
    let mut lines = Vec::new();
    for line in data["lines"].as_array().ok_or(InvalidPayload("lines"))? {
        if line.is_null() {
            return Err(InvalidPayload("line"));
        }
        if line["resolutionStatus"] != "resolved" || !truthy(&line["containedCatalogItemId"]) {
            continue;
        }
        // The delete uses the outer identity; each upsert uses its own line's
        // identities. Preserve repeats and order, even for the same line id.
        lines.push(ContentLine {
            line_id: text(line, "lineId")?.into(),
            container_item: text(line, "containerCatalogItemId")?.into(),
            container_product: product(line, "containerProductId")?,
            contained_item: text(line, "containedCatalogItemId")?.into(),
            contained_product: product(line, "containedProductId")?,
            content_type: text(line, "contentTypeId")?.into(),
            weight: line["contentTypeDiscoverySearchWeight"]
                .as_f64()
                .unwrap_or(0.2)
                .clamp(0.0, 1.0),
        });
    }
    Ok((id, Write::ReplaceContents { product_id, lines }))
}

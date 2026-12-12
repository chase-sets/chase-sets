//! Catalog's page-one count wire contract. No endpoint, credential, network
//! client, or permission to acquire a count lives here.

use std::{collections::BTreeMap, fmt::Write};

use serde::{Serialize, de::IgnoredAny};
use serde_json::{
    json,
    value::{RawValue, to_raw_value},
};

use crate::{count_fingerprint, current_count::trim};

const ONE_PIECE_CARD_FIELDS: &str = "id,name,number,printed_number,rarity,rarity_code,type,images,language,language_code,expansion,printings,variants";
const LORCANA_CARD_FIELDS: &str = "id,name,number,printed_number,rarity,rarity_code,supertype,ink_types,ink_type,images,language,language_code,expansion,printings,variants,tcgplayer_id";
const SEALED_FIELDS: &str = "id,name,type,images,language,language_code,expansion";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ScrydexCountKind {
    OnePieceCards,
    LorcanaCards,
    OnePieceSealed,
}

#[derive(Debug, Eq, PartialEq)]
pub struct ScrydexCountRequest {
    kind: ScrydexCountKind,
    path: String,
    query: Vec<(&'static str, String)>,
}

impl ScrydexCountRequest {
    /// Describe the incumbent's GET from an already owned count target.
    pub fn page_one(kind: ScrydexCountKind, parent: &str) -> Option<Self> {
        let mut query = vec![("page", "1".into())];
        let path = match kind {
            ScrydexCountKind::OnePieceCards | ScrydexCountKind::LorcanaCards => {
                let parent = trim(parent);
                if parent.is_empty() {
                    return None;
                }
                let parent = if parent
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
                {
                    parent.to_owned()
                } else {
                    format!("\"{}\"", parent.replace('"', "\\\""))
                };
                let (field, select) = if kind == ScrydexCountKind::LorcanaCards {
                    ("expansion.id", LORCANA_CARD_FIELDS)
                } else {
                    ("printings", ONE_PIECE_CARD_FIELDS)
                };
                query.extend([
                    ("page_size", "250".into()),
                    ("q", format!("{field}:{parent}")),
                    ("select", select.into()),
                ]);
                "cards".into()
            }
            ScrydexCountKind::OnePieceSealed => {
                if parent.is_empty() {
                    return None;
                }
                query.extend([
                    ("page_size", "100".into()),
                    ("select", SEALED_FIELDS.into()),
                ]);
                format!("expansions/{}/sealed", encode_component(parent))
            }
        };
        Some(Self { kind, path, query })
    }

    pub(crate) fn kind(&self) -> ScrydexCountKind {
        self.kind
    }

    pub fn path(&self) -> &str {
        &self.path
    }

    pub fn query(&self) -> &[(&'static str, String)] {
        &self.query
    }

    pub fn fingerprint(&self) -> Result<String, serde_json::Error> {
        let query: BTreeMap<_, _> = self.query.iter().map(|(k, v)| (*k, v)).collect();
        let request = to_raw_value(&json!({ "method": "GET", "path": self.path, "query": query }))?;
        count_fingerprint(&request)
    }
}

fn encode_component(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
            encoded.push(char::from(byte));
        } else {
            write!(encoded, "%{byte:02X}").expect("formatting a string cannot fail");
        }
    }
    encoded
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrydexPageOneCount {
    pub total_count: u32,
    pub page_size: u32,
    pub returned_page: u32,
    pub returned_item_count: u32,
}

impl ScrydexPageOneCount {
    /// Read only validated count metadata. Never keep card rows or use
    /// a response-provided link. Observation time belongs to the caller.
    pub fn decode(body: &RawValue) -> Option<Self> {
        if !body.get().trim_start().starts_with('{') {
            return None;
        }
        let body: BTreeMap<String, &RawValue> = serde_json::from_str(body.get()).ok()?;
        let field = |key| body.get(key).copied();
        let total_count = count_alias(field("total_count"), field("totalCount"))?;
        let page_size = count_alias(field("page_size"), field("pageSize"))?;
        let items: Vec<IgnoredAny> = serde_json::from_str(field("data")?.get()).ok()?;
        let returned_item_count = u32::try_from(items.len()).ok()?;
        if page_size == 0
            || count_number(field("page")?) != Some(1)
            || returned_item_count != total_count.min(page_size)
            || body
                .get("count")
                .is_some_and(|count| count_number(count) != Some(returned_item_count))
        {
            return None;
        }
        Some(Self {
            total_count,
            page_size,
            returned_page: 1,
            returned_item_count,
        })
    }
}

fn count_number(value: &RawValue) -> Option<u32> {
    // Parse the original number, not a reserialized approximated JSON value:
    // 1, 1.0 and 1e0 are the same binary64 Number in the incumbent.
    let n = value.get().parse::<f64>().ok()?;
    (n.fract() == 0.0 && (0.0..=f64::from(i32::MAX)).contains(&n)).then_some(n as u32)
}

fn count_alias(primary: Option<&RawValue>, alias: Option<&RawValue>) -> Option<u32> {
    match (primary, alias) {
        (Some(primary), Some(alias)) => {
            let primary = count_number(primary)?;
            (count_number(alias) == Some(primary)).then_some(primary)
        }
        (Some(value), None) | (None, Some(value)) => count_number(value),
        (None, None) => None,
    }
}

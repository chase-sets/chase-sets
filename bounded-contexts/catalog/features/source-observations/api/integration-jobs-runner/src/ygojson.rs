//! What YGOJSON is asked for, and the record its file becomes. `providers/ygojson/adapter.ts`.
use crate::{json, mapping::plain};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value};
use std::collections::BTreeMap;

pub const SETS: &str = "ygojson:yugioh:set:reference-data";
pub const SEALED: &str = "ygojson:yugioh:sealed-product:reference-data";
/// All that is asked of YGOJSON is below it.
pub const HOST: &str = "https://raw.githubusercontent.com/iconmaster5326/YGOJSON/refs/heads/v1/";

/// A set or a sealed product, by its id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    id: String,
    is_set: bool,
}

impl Plan {
    /// `planImport` of what a target says.
    pub fn read(unit: &str, values: &BTreeMap<&str, String>) -> Result<Self, String> {
        let first = |members: &[&str]| {
            let said = members.iter().find_map(|member| values.get(member));
            let said = said.map(|said| js::trim(said).to_owned());
            said.filter(|said| !said.is_empty())
        };
        let id = match unit {
            SETS => {
                first(&["setId", "setName"]).ok_or("YGOJSON set import planning requires setId.")?
            }
            SEALED => first(&["sealedProductId", "productId"])
                .ok_or("YGOJSON sealed-product import planning requires sealedProductId.")?,
            _ => {
                return Err(format!(
                    "YGOJSON adapter does not support Catalog integration unit '{unit}'."
                ));
            }
        };
        // An import by a set's name alone has the name as its id too.
        if unit == SETS && first(&["setName"]).as_ref() == Some(&id) && !is_id(&id) {
            return Err(format!(
                "'{id}' is a set name, not a YGOJSON set id. Accept the set that provider discovery found, or enter its id."
            ));
        }
        Ok(Self {
            id,
            is_set: unit == SETS,
        })
    }

    pub fn url(&self) -> String {
        let place = if self.is_set {
            "sets"
        } else {
            "sealedProducts"
        };
        format!("{HOST}individual/{place}/{}.json", self.id)
    }

    /// The payload of the file.
    pub fn payload(&self, body: &str) -> Result<Value, String> {
        let (kind, member, name) = match self.is_set {
            true => ("set-reference", "set", "set"),
            false => (
                "sealed-product-reference",
                "sealedProduct",
                "sealed-product",
            ),
        };
        let sent = json::parse(body).filter(|sent| !sent.is_null());
        let sent = sent.ok_or_else(|| format!("YGOJSON {name} '{}' cannot be read.", self.id))?;
        let id = sent.get("id").filter(|id| !id.is_null());
        let has_id = id.is_none_or(|id| plain(id).is_some_and(|id| !js::trim(&id).is_empty()));
        if !has_id {
            return Err(format!("YGOJSON {name} payload is missing id."));
        }
        Ok(Map::from_iter([
            ("kind".to_owned(), kind.into()),
            (member.to_owned(), sent),
            ("sourceUrl".to_owned(), self.url().into()),
        ])
        .into())
    }
}

/// `YGOJSON_ID`
fn is_id(text: &str) -> bool {
    let parts: Vec<&str> = text.split('-').collect();
    parts.iter().map(|part| part.len()).eq([8, 4, 4, 4, 12])
        && parts.concat().bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests;

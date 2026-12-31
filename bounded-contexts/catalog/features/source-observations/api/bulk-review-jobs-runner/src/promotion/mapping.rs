//! What Catalog calls the Item, the category and the fields a profile maps its cards to.
//! `loadCatalogItemPromotionProfile` and `candidateCatalogMapping`.
use super::{
    Refusal, alike,
    snapshot::{FACTS, path_of},
    text,
};
use serde_json::{Map, Value, json};

#[derive(Debug, Clone, PartialEq)]
pub struct Mapping {
    pub blueprint: String,
    pub blueprint_key: Value,
    pub category: String,
    pub fields: Value,
}

/// Where an id is looked up by its key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Table {
    Blueprints,
    Categories,
    Fields,
}

impl Table {
    pub fn name(self) -> &'static str {
        match self {
            Self::Blueprints => "catalog_blueprints",
            Self::Categories => "catalog_categories",
            Self::Fields => "catalog_fields",
        }
    }
}

#[expect(async_fn_in_trait, reason = "one task runs a promotion")]
pub trait Ids {
    type Error: From<Refusal>;

    /// The id of what is in use under each of these keys, in their order.
    async fn active(&mut self, keys: &[(Table, &str)]) -> Result<Vec<Option<String>>, Self::Error>;
}

impl Mapping {
    pub async fn load<R: Ids>(profile: &Value, reads: &mut R) -> Result<Self, R::Error> {
        let of = &profile["catalogFieldMapping"];
        let blueprint_key = of.get("blueprintKey").cloned().unwrap_or_default();
        let kind = text(&profile["normalizedObservationMapping"], "kind").unwrap_or_default();
        let own = |name: &'static str| (name, text(&of["fieldKeys"], name));
        let mut wanted = [
            "cardNumber",
            "cardName",
            "expansion",
            "rarity",
            "cardVariant",
            "cardIllustrator",
            "releaseYear",
        ]
        .map(own)
        .to_vec();
        if kind == "lorcana-card-print" {
            wanted.push(("inkColor", Some("ink-color")));
        }
        if ["lorcana-card-print", "one-piece-card-print"].contains(&kind) {
            wanted.push(("finish", Some("card-variant")));
        }
        for (name, key) in ["set", "packCount"].map(own) {
            wanted.extend(
                key.filter(|key| !key.is_empty())
                    .map(|key| (name, Some(key))),
            );
        }
        let mut asked = vec![
            (Table::Blueprints, text(of, "blueprintKey")),
            (Table::Categories, text(of, "categoryKey")),
        ];
        asked.extend(wanted.iter().map(|(_, key)| (Table::Fields, *key)));
        let asked = asked.into_iter();
        let asked = asked.map(|(table, key)| (table, key.unwrap_or("undefined")));
        let asked: Vec<_> = asked.collect();
        let found = reads.active(&asked).await?;
        // The first that is missing is the one told of.
        let mut ids = Vec::new();
        for (at, asked) in asked.into_iter().enumerate() {
            ids.push(required(profile, asked, found.get(at).cloned().flatten())?);
        }
        let mut ids = ids.into_iter();
        let mut next = || ids.next().unwrap_or_default();
        let (blueprint, category) = (next(), next());
        let mut fields = Map::new();
        for (name, _) in wanted {
            fields.insert(name.into(), next().into());
        }
        Ok(Self {
            blueprint,
            blueprint_key,
            category,
            fields: fields.into(),
        })
    }

    /// Whether two records of a card become the same kind of Item.
    pub fn is(&self, other: &Self) -> bool {
        self.blueprint == other.blueprint
            && self.category == other.category
            && alike(&self.fields, &other.fields)
    }

    fn field(&self, name: &str) -> Option<&str> {
        text(&self.fields, name)
    }

    /// `cardVariantField`: the profile of some games calls the type of a card its variant.
    pub fn variant(&self) -> Option<&str> {
        self.field("finish").or_else(|| self.field("cardVariant"))
    }

    /// `candidateCatalogMapping`: what a plan writes to which field, for a record that says this and
    /// a card whose variant is known or not.
    pub fn catalog(
        &self,
        facts: &Value,
        names_variant: bool,
        reference: &str,
    ) -> Result<Value, Refusal> {
        let of = reference_field(text(facts, "kind").unwrap_or_default());
        let set = of.map(|of| {
            let id = self.field(of).filter(|id| !id.is_empty());
            id.ok_or_else(|| Refusal::blocked("missing-reference-record-target", of))
        });
        let set = set.transpose()?;
        let mut fields = Vec::new();
        for fact in &FACTS {
            let is_listed = match fact.name {
                "productForm" => facts.get("sealedProductForm").is_some(),
                "cardVariant" => names_variant,
                _ => true,
            };
            let id = match fact.name {
                "cardVariant" => self.variant(),
                _ => self.field(fact.field),
            };
            let Some(id) = id.filter(|id| is_listed && !id.is_empty()) else {
                continue;
            };
            let kind = if fact.is_localized {
                "localized-text"
            } else {
                "raw"
            };
            let mut field = json!({
                "fieldPath": fact.path(), "fieldId": id, "valueKind": kind, "factKey": fact.name,
            });
            if fact.is_required {
                field["required"] = true.into();
            }
            fields.push(field);
        }
        if let Some((id, of)) = set.zip(of) {
            let name = if of == "expansion" {
                "expansionName"
            } else {
                "setName"
            };
            fields.push(json!({
                "fieldPath": path_of(name),
                "fieldId": id,
                "valueKind": "reference-record",
                "referenceRecordId": reference,
                "required": true,
            }));
        }
        let mut catalog = json!({ "blueprintId": self.blueprint });
        if !self.blueprint_key.is_null() {
            catalog["blueprintKey"] = self.blueprint_key.clone();
        }
        catalog["categoryId"] = self.category.clone().into();
        catalog["fields"] = fields.into();
        Ok(catalog)
    }
}

/// `requireCatalogIdByKey`
fn required(
    profile: &Value,
    (table, key): (Table, &str),
    found: Option<String>,
) -> Result<String, Refusal> {
    if let Some(id) = found.filter(|id| !id.is_empty()) {
        return Ok(id);
    }
    let name = text(profile, "displayName").unwrap_or_default();
    let table = table.name();
    let words = format!(
        "{name} promotion requires active Catalog {table} key '{key}'. Run the Catalog integration bootstrap first."
    );
    Err(Refusal::plain(words))
}

/// `promotionReferenceFieldKey`
pub fn reference_field(kind: &str) -> Option<&'static str> {
    match kind {
        "pokemon-card" | "pokemon-sealed-product" => Some("expansion"),
        "magic-card-print"
        | "magic-sealed-product"
        | "lorcana-card-print"
        | "lorcana-sealed-product"
        | "one-piece-card-print"
        | "one-piece-sealed-product"
        | "yugioh-card-print"
        | "yugioh-sealed-product" => Some("set"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::promotion::tests::done;

    /// Each key is in use, but for this one.
    struct Known(&'static str);

    impl Ids for Known {
        type Error = Refusal;

        async fn active(&mut self, keys: &[(Table, &str)]) -> Result<Vec<Option<String>>, Refusal> {
            let id = |(table, key): &(Table, &str)| {
                (*key != self.0).then(|| format!("{}:{key}", &table.name()[8..9]))
            };
            Ok(keys.iter().map(id).collect())
        }
    }

    fn profile(kind: &str) -> Value {
        json!({
            "displayName": "P",
            "normalizedObservationMapping": { "kind": kind },
            "catalogFieldMapping": {
                "blueprintKey": "card", "categoryKey": "cards",
                "fieldKeys": {
                    "cardNumber": "number", "cardName": "name", "expansion": "expansion",
                    "rarity": "rarity", "cardVariant": "type", "cardIllustrator": "artist",
                    "releaseYear": "year", "set": "set",
                },
            },
        })
    }

    fn mapping(kind: &str, missing: &'static str) -> Result<Mapping, Refusal> {
        done(Mapping::load(&profile(kind), &mut Known(missing)))
    }

    fn paths(catalog: &Value) -> Vec<&str> {
        let fields = super::super::list(catalog, "fields").iter();
        fields
            .map(|field| text(field, "fieldPath").unwrap())
            .collect()
    }

    #[test]
    fn a_lorcana_card_has_an_ink_and_a_finish_too() {
        let mapping = mapping("lorcana-card-print", "").unwrap();
        assert_eq!(mapping.variant(), Some("f:card-variant"));
        let facts = json!({ "kind": "lorcana-card-print" });
        let catalog = mapping.catalog(&facts, true, "rec").unwrap();
        let expected = [
            "catalogItem.name",
            "catalogItem.collectorNumber",
            "catalogItem.rarity",
            "catalogItem.inkColor",
            "catalogItem.cardVariant",
            "catalogItem.releaseYear",
            "catalogItem.setName",
        ];
        assert_eq!(paths(&catalog), expected);
        let members: Vec<&String> = catalog.as_object().unwrap().keys().collect();
        assert_eq!(
            members,
            ["blueprintId", "blueprintKey", "categoryId", "fields"]
        );
        assert_eq!(catalog["fields"][0]["required"], true);
        assert_eq!(catalog["fields"][6]["referenceRecordId"], "rec");
    }

    #[test]
    fn a_plan_lists_a_variant_or_a_form_only_where_there_is_one() {
        let mapping = mapping("pokemon-sealed-product", "").unwrap();
        assert_eq!(mapping.variant(), Some("f:type"));
        let facts = json!({ "kind": "pokemon-sealed-product", "sealedProductForm": "box" });
        let catalog = mapping.catalog(&facts, false, "rec").unwrap();
        assert!(paths(&catalog).contains(&"catalogItem.productForm"));
        assert!(!paths(&catalog).contains(&"catalogItem.cardVariant"));
        assert!(paths(&catalog).ends_with(&["catalogItem.expansionName"]));
    }

    #[test]
    fn a_key_that_is_not_in_use_is_named() {
        let told = mapping("pokemon-card", "artist").unwrap_err();
        let words = "P promotion requires active Catalog catalog_fields key 'artist'. Run the Catalog integration bootstrap first.";
        assert_eq!(told, Refusal::plain(words));
    }
}

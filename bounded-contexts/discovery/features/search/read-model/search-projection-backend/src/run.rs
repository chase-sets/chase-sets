//! Which facts of one Catalog item may share a refresh of what is shown of it.
//!
//! Most facts of an item set one part of it, and each is followed by a refresh that reads
//! the whole item again. When a transaction applies several in a row, only the last
//! refresh is ever seen. Two things would not come out the same with that one alone:
//!
//! - An archive removes the item's row, and what is stored beside it, so it shares with
//!   none.
//! - A value that a refresh would refuse, and that a later fact replaces, would never be
//!   judged. `replaces` says when a fact has to refresh the item before it writes.
use serde_json::Value;

/// A part of an item. A fact that sets it replaces what an earlier one set.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Part<'a> {
    Names,
    Description,
    Aliases,
    Blueprint,
    Field(&'a str),
    Category(&'a str),
    Status,
    Tags,
    Images,
    AssetSets,
    Fallback,
}

/// An item fact that may share its item's refresh with the ones beside it.
#[derive(Clone, Copy, Debug)]
pub struct ItemFact<'a> {
    item: &'a str,
    part: Part<'a>,
    /// A creation also sets the description.
    created: bool,
}

impl<'a> ItemFact<'a> {
    /// None: any other fact, an archive, or one whose ids are no text.
    pub fn read(kind: &str, stream: &'a str, data: &'a Value) -> Option<Self> {
        let text = |field: &str| data.get(field)?.as_str();
        let kind = kind.strip_prefix("catalog.catalog-item.")?;
        let item = match kind {
            "created" => text("itemId")?,
            "display-identity-resolved" | "aliases-resolved" => text("catalogItemId")?,
            _ => stream.strip_prefix("catalog.item-")?,
        };
        let part = match kind {
            "created" | "display-identity-resolved" => Part::Names,
            "metadata-revised" => Part::Description,
            "aliases-resolved" => Part::Aliases,
            "blueprint-assigned" => text("blueprintId").map(|_| Part::Blueprint)?,
            "field-value-set" | "field-value-cleared" => Part::Field(text("fieldId")?),
            "category-assigned" | "category-removed" => Part::Category(text("categoryId")?),
            "published" => Part::Status,
            "tags-set" => Part::Tags,
            "image-urls-set" => Part::Images,
            "product-asset-sets-set" => Part::AssetSets,
            "image-fallback-set" | "image-fallback-cleared" => Part::Fallback,
            _ => return None,
        };
        Some(Self {
            item,
            part,
            created: kind == "created",
        })
    }

    /// Whether one refresh after both shows what a refresh after each would.
    pub fn shares(&self, next: &ItemFact<'_>) -> bool {
        self.item == next.item
    }

    /// Whether this fact writes over what `earlier` wrote.
    pub fn replaces(&self, earlier: &ItemFact<'_>) -> bool {
        self.parts().any(|part| earlier.parts().any(|p| p == part))
    }

    fn parts(&self) -> impl Iterator<Item = Part<'a>> {
        [Some(self.part), self.created.then_some(Part::Description)]
            .into_iter()
            .flatten()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn read(kind: &str, data: Value) -> Option<ItemFact<'static>> {
        let data: &'static Value = Box::leak(Box::new(data));
        ItemFact::read(
            &format!("catalog.catalog-item.{kind}"),
            "catalog.item-card",
            data,
        )
    }

    fn every_kind() -> Vec<(&'static str, Value)> {
        vec![
            ("created", json!({"itemId":"card"})),
            ("display-identity-resolved", json!({"catalogItemId":"card"})),
            ("metadata-revised", json!({})),
            ("aliases-resolved", json!({"catalogItemId":"card"})),
            ("blueprint-assigned", json!({"blueprintId":"b"})),
            ("field-value-set", json!({"fieldId":"f"})),
            ("field-value-cleared", json!({"fieldId":"f"})),
            ("category-assigned", json!({"categoryId":"c"})),
            ("category-removed", json!({"categoryId":"c"})),
            ("published", json!({})),
            ("tags-set", json!({})),
            ("image-urls-set", json!({})),
            ("product-asset-sets-set", json!({})),
            ("image-fallback-set", json!({})),
            ("image-fallback-cleared", json!({})),
        ]
    }

    #[test]
    fn a_fact_replaces_only_what_sets_the_same_part() {
        let pairs = [
            ("created", "display-identity-resolved"),
            ("created", "metadata-revised"),
            ("field-value-set", "field-value-cleared"),
            ("category-assigned", "category-removed"),
            ("image-fallback-set", "image-fallback-cleared"),
        ];
        for (a, first) in every_kind() {
            for (b, second) in every_kind() {
                let (first, second) = (
                    read(a, first.clone()).unwrap(),
                    read(b, second.clone()).unwrap(),
                );
                let same = a == b || pairs.contains(&(a, b)) || pairs.contains(&(b, a));
                assert_eq!(second.replaces(&first), same, "{a} then {b}");
                assert!(first.shares(&second));
            }
        }
        let field = |id| read("field-value-set", json!({"fieldId":id})).unwrap();
        assert!(!field("g").replaces(&field("f")));
        let category = |id| read("category-assigned", json!({"categoryId":id})).unwrap();
        assert!(!category("d").replaces(&category("c")));
    }

    #[test]
    fn an_archive_or_another_item_shares_no_refresh() {
        assert!(read("archived", json!({})).is_none());
        assert!(read("retired", json!({})).is_none());
        assert!(read("unknown", json!({})).is_none());
        let other = read("created", json!({"itemId":"other"})).unwrap();
        assert!(!read("tags-set", json!({})).unwrap().shares(&other));
        assert!(ItemFact::read("catalog.field.created", "catalog.field-f", &json!({})).is_none());
        let elsewhere = "catalog.blueprint-b";
        assert!(ItemFact::read("catalog.catalog-item.tags-set", elsewhere, &json!({})).is_none());
    }

    #[test]
    fn an_id_that_is_no_text_shares_no_refresh() {
        for (kind, field) in [
            ("created", "itemId"),
            ("display-identity-resolved", "catalogItemId"),
            ("aliases-resolved", "catalogItemId"),
            ("blueprint-assigned", "blueprintId"),
            ("field-value-set", "fieldId"),
            ("category-assigned", "categoryId"),
        ] {
            assert!(read(kind, json!({})).is_none());
            assert!(read(kind, json!({field: 1})).is_none());
        }
    }
}

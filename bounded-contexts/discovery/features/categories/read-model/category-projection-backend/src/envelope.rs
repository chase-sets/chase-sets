use chase_sets_discovery_projection_slugs::create_marketplace_slug;
use serde::Deserialize;
use serde_json::Value;

use crate::{CategoryStatus, ItemStatus, Plan, Snapshot, Write, localized};

const CATEGORY_PREFIX: &str = "catalog.category-";
const ITEM_PREFIX: &str = "catalog.item-";

/// Consumer transport fields read by this handler. Runtime ledger and cursor
/// fields do not participate in planning the projection.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogTransportEvent {
    #[serde(rename = "type")]
    event_type: String,
    stream_id: Option<String>,
    data: Value,
    timing: Timing,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Timing {
    recorded_at: String,
}

#[derive(Debug, Eq, PartialEq)]
pub enum DecodeError {
    UnknownEvent,
    WrongStream,
    InvalidPayload(&'static str),
    InvalidLocale,
}

impl CatalogTransportEvent {
    pub fn plan(&self) -> Result<Plan, DecodeError> {
        let (id, write) = match self.event_type.as_str() {
            "catalog.category.created" => {
                let id = self.required_text("categoryId")?;
                (id, Write::UpsertDraftCategory(self.snapshot(id)?))
            }
            "catalog.category.revised" => {
                let id = self.stream_id(CATEGORY_PREFIX)?;
                (id, Write::ReviseCategory(self.snapshot(id)?))
            }
            "catalog.category.published" => (
                self.stream_id(CATEGORY_PREFIX)?,
                Write::SetCategoryStatus(CategoryStatus::Active),
            ),
            "catalog.category.deprecated" => (
                self.stream_id(CATEGORY_PREFIX)?,
                Write::SetCategoryStatus(CategoryStatus::Deprecated),
            ),
            "catalog.category.archived" => (
                self.stream_id(CATEGORY_PREFIX)?,
                Write::SetCategoryStatus(CategoryStatus::Archived),
            ),
            "catalog.catalog-item.created" => {
                (self.required_text("itemId")?, Write::UpsertDraftItem)
            }
            "catalog.catalog-item.category-assigned" => (
                self.stream_id(ITEM_PREFIX)?,
                Write::AppendCategory(self.required_text("categoryId")?.into()),
            ),
            "catalog.catalog-item.category-removed" => (
                self.stream_id(ITEM_PREFIX)?,
                Write::RemoveAllCategory(self.required_text("categoryId")?.into()),
            ),
            "catalog.catalog-item.published" => (
                self.stream_id(ITEM_PREFIX)?,
                Write::SetItemStatus(ItemStatus::Active),
            ),
            "catalog.catalog-item.retired" | "catalog.catalog-item.archived" => (
                self.stream_id(ITEM_PREFIX)?,
                Write::SetItemStatus(ItemStatus::Archived),
            ),
            _ => return Err(DecodeError::UnknownEvent),
        };
        Ok(Plan {
            id: id.into(),
            recorded_at: self.timing.recorded_at.clone(),
            write,
        })
    }

    fn stream_id(&self, prefix: &str) -> Result<&str, DecodeError> {
        self.stream_id
            .as_deref()
            .and_then(|s| s.strip_prefix(prefix))
            .ok_or(DecodeError::WrongStream)
    }

    fn required_text(&self, field: &'static str) -> Result<&str, DecodeError> {
        self.data[field]
            .as_str()
            .ok_or(DecodeError::InvalidPayload(field))
    }

    fn snapshot(&self, id: &str) -> Result<Snapshot, DecodeError> {
        let name = localized::resolve_english(&self.data["name"])?;
        let description = localized::resolve_english(&self.data["description"])?;
        let parent_category_id = match &self.data["parentCategoryId"] {
            Value::Null => None,
            Value::String(parent) => Some(parent.clone()),
            _ => return Err(DecodeError::InvalidPayload("parentCategoryId")),
        };
        let display_order = self.data["displayOrder"]
            .as_f64()
            .filter(|n| *n >= f64::from(i32::MIN) && *n <= f64::from(i32::MAX) && n.fract() == 0.0)
            .ok_or(DecodeError::InvalidPayload("displayOrder"))? as i32;
        Ok(Snapshot {
            key: self.required_text("key")?.into(),
            slug: create_marketplace_slug(&[Some(&name)], id),
            name,
            description,
            parent_category_id,
            display_order,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CategoryRedirect, Refresh};
    use serde_json::json;

    fn plan(kind: &str, stream: Option<&str>, data: Value) -> Result<Plan, DecodeError> {
        let mut envelope = json!({
            "type": kind, "data": data,
            "timing": { "occurredAt": "earlier", "recordedAt": "recorded" },
            "streamVersion": 99,
        });
        if let Some(stream) = stream {
            envelope["streamId"] = json!(stream);
        }
        serde_json::from_value::<CatalogTransportEvent>(envelope)
            .unwrap()
            .plan()
    }

    #[test]
    fn create_upserts_snapshot_from_payload_and_refreshes_only_self() {
        let plan = plan("catalog.category.created", Some("catalog.category-other"), json!({
            "categoryId":"cat-01", "key":"a", "displayOrder":-2, "name":"  Café & Ｆｏｉｌ Straße  ",
        })).unwrap();
        assert_eq!(plan.id, "cat-01");
        assert_eq!(plan.recorded_at, "recorded");
        assert_eq!(plan.refresh(), Refresh::Category("cat-01"));
        assert_eq!(plan.redirect(Some("older")), None);
        assert_eq!(
            plan.write,
            Write::UpsertDraftCategory(Snapshot {
                key: "a".into(),
                slug: "cafe-and-foil-stra-e-cat-01-12on5tt".into(),
                name: "Café & Ｆｏｉｌ Straße".into(),
                description: String::new(),
                parent_category_id: None,
                display_order: -2,
            })
        );
    }

    #[test]
    fn revise_preserves_status_and_redirects_only_a_real_changed_slug() {
        for parent in [Value::Null, json!("parent")] {
            let plan = plan("catalog.category.revised", Some("catalog.category-cat"), json!({
                "categoryId":"ignored", "key":"key", "parentCategoryId":parent, "displayOrder":3.0,
                "name":{"defaultLocale":"de", "values":{"en":" first ","de":"not selected"," EN ":" last "}},
                "description":"\u{feff} desc \u{2029}",
            })).unwrap();
            assert_eq!(plan.id, "cat");
            let Write::ReviseCategory(snapshot) = &plan.write else {
                panic!("expected revision")
            };
            assert_eq!(snapshot.name, "last");
            assert_eq!(snapshot.description, "desc");
            assert_eq!(snapshot.display_order, 3);
            assert_eq!(snapshot.parent_category_id.as_deref(), parent.as_str());
            assert_eq!(plan.refresh(), Refresh::CategoryAndDirectChildren("cat"));
            for prior in [None, Some(""), Some(snapshot.slug.as_str())] {
                assert_eq!(plan.redirect(prior), None);
            }
            assert_eq!(
                plan.redirect(Some("old")),
                Some(CategoryRedirect {
                    category_id: "cat",
                    previous_slug: "old",
                    next_slug: &snapshot.slug,
                    updated_at: "recorded",
                })
            );
        }
    }

    #[test]
    fn category_status_touches_self_and_direct_children() {
        for (kind, status) in [
            ("catalog.category.published", CategoryStatus::Active),
            ("catalog.category.deprecated", CategoryStatus::Deprecated),
            ("catalog.category.archived", CategoryStatus::Archived),
        ] {
            let p = plan(
                kind,
                Some("catalog.category-c-1"),
                json!({"categoryId":"other"}),
            )
            .unwrap();
            assert_eq!(p.write, Write::SetCategoryStatus(status));
            assert_eq!(p.refresh(), Refresh::CategoryAndDirectChildren("c-1"));
            assert_eq!(p.recorded_at, "recorded");
            assert_eq!(p.redirect(Some("old")), None);
        }
    }

    #[test]
    fn item_create_touches_only_payload_item_and_status_refreshes_current_memberships() {
        let created = plan(
            "catalog.catalog-item.created",
            Some("other"),
            json!({"itemId":"from-data"}),
        )
        .unwrap();
        assert_eq!(created.id, "from-data");
        assert_eq!(created.write, Write::UpsertDraftItem);
        assert_eq!(created.refresh(), Refresh::None);
        for (kind, status) in [
            ("catalog.catalog-item.published", ItemStatus::Active),
            ("catalog.catalog-item.retired", ItemStatus::Archived),
            ("catalog.catalog-item.archived", ItemStatus::Archived),
        ] {
            let p = plan(kind, Some("catalog.item-i"), json!({"itemId":"ignored"})).unwrap();
            assert_eq!(p.write, Write::SetItemStatus(status));
            assert_eq!(p.refresh(), Refresh::CurrentMembershipsOfItem("i"));
            assert_eq!(p.recorded_at, "recorded");
        }
    }

    #[test]
    fn repeated_assignments_remain_appends_removal_is_all_matches() {
        for (kind, op) in [
            (
                "catalog.catalog-item.category-assigned",
                Write::AppendCategory("b".into()),
            ),
            (
                "catalog.catalog-item.category-assigned",
                Write::AppendCategory("b".into()),
            ),
            (
                "catalog.catalog-item.category-removed",
                Write::RemoveAllCategory("b".into()),
            ),
        ] {
            let p = plan(
                kind,
                Some("catalog.item-a"),
                json!({"categoryId":"b","itemId":"other"}),
            )
            .unwrap();
            assert_eq!(p.id, "a");
            assert_eq!(p.write, op);
            assert_eq!(p.refresh(), Refresh::Category("b"));
            assert_eq!(p.recorded_at, "recorded");
        }
    }

    #[test]
    fn stream_prefix_contract_includes_empty_suffix() {
        for (kind, prefix, wrong) in [
            ("catalog.category.archived", CATEGORY_PREFIX, ITEM_PREFIX),
            (
                "catalog.catalog-item.published",
                ITEM_PREFIX,
                CATEGORY_PREFIX,
            ),
        ] {
            for stream in [None, Some(""), Some(wrong), Some("x-catalog.item-y")] {
                assert_eq!(plan(kind, stream, json!({})), Err(DecodeError::WrongStream));
            }
            assert_eq!(plan(kind, Some(prefix), json!({})).unwrap().id, "");
        }
        assert_eq!(
            plan("catalog.unsubscribed", None, json!({})),
            Err(DecodeError::UnknownEvent)
        );
    }

    #[test]
    fn refuses_unrepresentable_snapshots_and_missing_payload_identities() {
        for (field, value) in [
            ("displayOrder", json!(1.5)),
            ("displayOrder", json!(2147483648_i64)),
            ("displayOrder", Value::Null),
            ("parentCategoryId", json!(17)),
            ("key", Value::Null),
        ] {
            let mut data = json!({"displayOrder":0,"key":"k"});
            data[field] = value;
            assert_eq!(
                plan("catalog.category.revised", Some("catalog.category-c"), data),
                Err(DecodeError::InvalidPayload(field))
            );
        }
        for (kind, key) in [
            ("catalog.category.created", "categoryId"),
            ("catalog.catalog-item.created", "itemId"),
            ("catalog.catalog-item.category-assigned", "categoryId"),
        ] {
            assert_eq!(
                plan(kind, Some("catalog.item-a"), json!({})),
                Err(DecodeError::InvalidPayload(key))
            );
        }
    }
}

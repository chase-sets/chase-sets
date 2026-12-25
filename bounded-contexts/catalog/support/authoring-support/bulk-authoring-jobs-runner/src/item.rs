//! A Catalog Item as its stream leaves it, in what the commands of a bulk job ask
//! of it (`evolveCatalogItem`).
use crate::{Candidate, Outcome, Refusal, Unread};
use chase_sets_catalog_admin_item_runner::{Collation, history::FieldValue};
use chase_sets_projection_runner::Fact;
use serde_json::{Value, json};

pub const STREAM: &str = "catalog.item-";
pub const UNCREATED: &str = "Catalog item must be created first.";
pub const REMOVED: &str = "catalog.catalog-item.draft-removed";
pub(crate) const NOT_FOUND: &str = "Catalog Item was not found.";
/// What both the preview and the command say of an item that is no draft.
pub(crate) const NO_DRAFT: &str = "Only draft items can be removed.";
pub(crate) const REMOVE_NONE: &str = "Choose at least one Catalog Item to remove.";

/// `CatalogItemState`, in the members a bulk job's commands read. A member as its
/// event stores it is None where the event leaves it out.
#[derive(Debug, Clone, PartialEq)]
pub struct State {
    pub id: Option<String>,
    pub language: Option<Value>,
    pub title: Option<Value>,
    pub subtitle: Option<Value>,
    pub status: &'static str,
    pub blueprint: Option<String>,
    pub fields: Vec<FieldValue>,
    pub categories: Vec<String>,
    pub tags: Vec<String>,
}

/// The events that change none of those.
const QUIET: [&str; 12] = [
    "display-identity-resolved",
    "aliases-resolved",
    "image-urls-set",
    "product-asset-sets-set",
    "image-fallback-set",
    "image-fallback-cleared",
    "external-product-reference-linked",
    "external-catalog-item-reference-linked",
    "external-product-reference-unlinked",
    "external-catalog-item-reference-unlinked",
    "gtin-linked",
    "gtin-unlinked",
];

impl State {
    pub fn created(&self) -> bool {
        self.id.is_some()
    }

    pub fn read(history: &[Fact]) -> Result<Self, Unread> {
        let collation = Collation::new().map_err(|_| Unread)?;
        let mut state = Self {
            id: None,
            language: Some("en".into()),
            title: None,
            subtitle: None,
            status: "draft",
            blueprint: None,
            fields: Vec::new(),
            categories: Vec::new(),
            tags: Vec::new(),
        };
        for fact in history {
            state.follow(&fact.kind, &fact.payload, collation)?;
        }
        Ok(state)
    }

    /// The state one more event leaves.
    pub fn after(mut self, kind: &str, payload: &Value) -> Result<Self, Unread> {
        let collation = Collation::new().map_err(|_| Unread)?;
        self.follow(kind, payload, collation)?;
        Ok(self)
    }

    fn follow(&mut self, kind: &str, payload: &Value, collation: Collation) -> Result<(), Unread> {
        let change = kind.strip_prefix("catalog.catalog-item.");
        let member = |name: &str| payload.get(name).filter(|value| !value.is_null());
        let text = |name: &str| member(name).and_then(Value::as_str).map(str::to_owned);
        // An event that names a record names it by a text.
        let named = |name: &str| text(name).ok_or(Unread);
        match change.ok_or(Unread)? {
            change @ ("created" | "metadata-revised") => {
                if change == "created" {
                    self.id = Some(named("itemId")?);
                    self.status = "draft";
                }
                self.language = member("languageCode").cloned();
                self.title = member("title").cloned();
                self.subtitle = member("subtitle").cloned();
            }
            "blueprint-assigned" => self.blueprint = Some(named("blueprintId")?),
            "published" => {
                self.blueprint = Some(named("blueprintId")?);
                self.status = "active";
            }
            "field-value-set" => {
                let set = FieldValue::read(payload).map_err(|_| Unread)?;
                self.fields.retain(|held| held.field != set.field);
                self.fields.push(set);
                self.fields
                    .sort_by(|left, right| collation.compare(&left.field, &right.field));
            }
            "field-value-cleared" => {
                let field = named("fieldId")?;
                self.fields.retain(|held| held.field != field);
            }
            // A repeated assignment is kept, as the incumbent keeps it.
            "category-assigned" => {
                self.categories.push(named("categoryId")?);
                sort(&mut self.categories, collation);
            }
            "category-removed" => {
                let category = named("categoryId")?;
                self.categories.retain(|held| *held != category);
            }
            "tags-set" => self.tags = texts(member("tags")).ok_or(Unread)?,
            "retired" | "archived" => self.status = "archived",
            "draft-removed" => self.status = "removed",
            change if QUIET.contains(&change) => {}
            _ => return Err(Unread),
        }
        Ok(())
    }
}

/// An array of texts, or None for anything else.
pub(crate) fn texts(value: Option<&Value>) -> Option<Vec<String>> {
    let texts = value?.as_array()?.iter();
    texts.map(|text| text.as_str().map(str::to_owned)).collect()
}

/// By `localeCompare`.
pub(crate) fn sort(texts: &mut [String], collation: Collation) {
    texts.sort_by(|left, right| collation.compare(left, right));
}

/// `previewBulkRemoveDrafts` of one item.
pub fn removal(id: &str, row: Option<(&str, &str)>) -> Candidate {
    let (title, status) = row.unwrap_or((id, "missing"));
    let item = json!({ "catalog_item_id": id, "title": title, "status": status });
    match (row, status) {
        (None, _) => Candidate::new(item, Outcome::Skipped, Some(NOT_FOUND)),
        (_, "draft") => Candidate::new(item, Outcome::Ready, None),
        _ => Candidate::new(item, Outcome::Skipped, Some(NO_DRAFT)),
    }
}

/// `RemoveDraftCatalogItem`.
pub fn remove(state: &State) -> Option<Refusal> {
    if !state.created() {
        return Some(UNCREATED.into());
    }
    (state.status != "draft").then(|| NO_DRAFT.into())
}

/// The candidate once its draft was removed.
pub fn removed(candidate: &mut Candidate) {
    candidate.set("status", "removed");
    candidate.end(Outcome::Succeeded, None);
}

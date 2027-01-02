//! The edits an operator makes to many Catalog Items at once: their blueprint, a
//! category or their tags.
use crate::{
    Candidate, Outcome, Refusal, Unread,
    extension::{CLOSED, Extension, INCOMPATIBLE},
    item::{NOT_FOUND, State, UNCREATED, sort, texts},
    unique,
};
use chase_sets_catalog_admin_item_runner::Collation;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

pub const INVALID: &str = "Catalog Item bulk edit operation is invalid.";
pub(crate) const NO_BLUEPRINT: &str = "Bulk blueprint assignment requires a blueprint ID.";
pub(crate) const NO_CATEGORY: &str = "Bulk category edits require a category ID.";
pub(crate) const NO_TAGS: &str = "Bulk tag edits require at least one tag.";
pub const EDIT_NONE: &str = "Choose at least one Catalog Item to edit.";

/// `BulkEditCatalogItemOperation`, normalized.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Operation {
    AssignBlueprint(String),
    AssignCategory(String),
    RemoveCategory(String),
    SetTags(Vec<String>),
    MergeTags(Vec<String>),
    ClearTags,
}
use Operation::{AssignBlueprint, AssignCategory, ClearTags, MergeTags, RemoveCategory, SetTags};

/// An item's row, as `listCatalogItemsForBulkEdit` reads it.
#[derive(Debug, Clone, PartialEq)]
pub struct Row {
    pub title: String,
    pub blueprint: Option<String>,
    pub status: String,
    pub categories: Value,
    pub tags: Value,
}

impl Operation {
    /// `parseEditOperation`, then `normalizeBulkEditOperation`.
    pub fn read(operation: Option<&Value>) -> Result<Self, Refusal> {
        let member = |name: &str| operation?.get(name);
        let text = |name: &str| member(name).and_then(Value::as_str);
        let id = |name: &str, none: &'static str| {
            let id = js::trim(text(name).ok_or(INVALID)?);
            if id.is_empty() {
                return Err(Refusal::from(none));
            }
            Ok(id.to_owned())
        };
        let tags = || {
            let tags = normal(texts(member("tags")).ok_or(INVALID)?)?;
            if tags.is_empty() {
                return Err(Refusal::from(NO_TAGS));
            }
            Ok(tags)
        };
        Ok(match text("action") {
            Some("assignBlueprint") => AssignBlueprint(id("blueprintId", NO_BLUEPRINT)?),
            Some("assignCategory") => AssignCategory(id("categoryId", NO_CATEGORY)?),
            Some("removeCategory") => RemoveCategory(id("categoryId", NO_CATEGORY)?),
            Some("setTags") => SetTags(tags()?),
            Some("mergeTags") => MergeTags(tags()?),
            Some("clearTags") => ClearTags,
            _ => return Err(INVALID.into()),
        })
    }

    pub const fn action(&self) -> &'static str {
        match self {
            AssignBlueprint(_) => "assignBlueprint",
            AssignCategory(_) => "assignCategory",
            RemoveCategory(_) => "removeCategory",
            SetTags(_) => "setTags",
            MergeTags(_) => "mergeTags",
            ClearTags => "clearTags",
        }
    }

    /// `classifyBulkEditCandidates` of one item.
    pub fn change_of<'a>(
        &'a self,
        status: &str,
        current: Option<&'a str>,
    ) -> Option<(&'a str, &'a str)> {
        let Self::AssignBlueprint(to) = self else {
            return None;
        };
        let from = current?;
        (status == "active" && from != to).then_some((from, to))
    }

    pub fn candidate(
        &self,
        id: &str,
        row: Option<&Row>,
        proof: Option<&Extension>,
    ) -> Result<Candidate, Unread> {
        let Some(row) = row else {
            let missing = json!({
                "catalog_item_id": id, "title": id, "status": "missing",
                "blueprint_id": null, "category_ids": [], "tags": [],
            });
            return Ok(Candidate::new(missing, Outcome::Skipped, Some(NOT_FOUND)));
        };
        let kept = |value: &Value| -> Vec<String> {
            let entries = value.as_array().into_iter().flatten();
            entries
                .filter_map(|entry| entry.as_str().map(str::to_owned))
                .collect()
        };
        let categories = kept(&row.categories);
        let tags = normal(kept(&row.tags)).map_err(|_| Unread)?;
        let why = self.blocked(row, &categories, &tags, proof)?;
        let item = json!({
            "catalog_item_id": id, "title": row.title, "status": row.status,
            "blueprint_id": row.blueprint, "category_ids": categories, "tags": tags,
        });
        Ok(match why {
            Some(why) => Candidate::new(item, Outcome::Skipped, Some(&why)),
            None => Candidate::new(item, Outcome::Ready, None),
        })
    }

    /// `bulkEditBlockedReason`.
    fn blocked(
        &self,
        row: &Row,
        categories: &[String],
        tags: &[String],
        proof: Option<&Extension>,
    ) -> Result<Option<String>, Unread> {
        let why = match self {
            AssignBlueprint(_) if !matches!(row.status.as_str(), "draft" | "active") => {
                Some(CLOSED)
            }
            AssignBlueprint(to) if row.blueprint.as_ref() == Some(to) => {
                Some("Catalog Item already uses that blueprint.")
            }
            AssignBlueprint(to) => (row.status == "active"
                && !proof.is_some_and(|proof| proof.proves(row.blueprint.as_deref(), to)))
            .then_some(INCOMPATIBLE),
            _ if row.status == "archived" => Some("Archived Catalog Items cannot be modified."),
            AssignCategory(category) => categories
                .contains(category)
                .then_some("Catalog Item already belongs to that category."),
            RemoveCategory(category) => (!categories.contains(category))
                .then_some("Catalog Item does not belong to that category."),
            ClearTags => tags
                .is_empty()
                .then_some("Catalog Item already has no tags."),
            SetTags(_) | MergeTags(_) => {
                (self.tags(tags)? == tags).then_some("Catalog Item already has those tags.")
            }
        };
        Ok(why.map(str::to_owned))
    }

    /// `tagsForBulkEdit`.
    fn tags(&self, current: &[String]) -> Result<Vec<String>, Unread> {
        match self {
            ClearTags => Ok(Vec::new()),
            SetTags(tags) => Ok(tags.clone()),
            MergeTags(tags) => {
                normal(current.iter().chain(tags).cloned().collect()).map_err(|_| Unread)
            }
            _ => normal(current.to_vec()).map_err(|_| Unread),
        }
    }

    /// `commandForBulkEdit` and what `decideCatalogItem` makes of it: the event, or
    /// why there is none. A merge adds to the tags the stream has by then.
    pub fn decide(
        &self,
        state: &State,
        proof: Option<&Extension>,
    ) -> Result<Result<(&'static str, Value), Refusal>, Unread> {
        if !state.created() {
            return Ok(Err(UNCREATED.into()));
        }
        if let AssignBlueprint(blueprint) = self {
            return Ok(
                if state.status == "draft"
                    || (state.status == "active"
                        && proof.is_some_and(|proof| {
                            proof.proves(state.blueprint.as_deref(), blueprint)
                        }))
                {
                    let payload = json!({ "blueprintId": blueprint });
                    Ok(("catalog.catalog-item.blueprint-assigned", payload))
                } else {
                    Err(if state.status == "active" {
                        INCOMPATIBLE
                    } else {
                        CLOSED
                    }
                    .into())
                },
            );
        }
        match state.status {
            "archived" => return Ok(Err("Archived items cannot be modified.".into())),
            "removed" => return Ok(Err("Removed draft items cannot be modified.".into())),
            _ => {}
        }
        Ok(match self {
            AssignCategory(category) if state.categories.contains(category) => {
                Err("Item already belongs to that category.".into())
            }
            AssignCategory(category) => {
                let payload = json!({ "categoryId": category });
                Ok(("catalog.catalog-item.category-assigned", payload))
            }
            RemoveCategory(category) if !state.categories.contains(category) => {
                Err("Item does not belong to that category.".into())
            }
            RemoveCategory(category) => {
                let payload = json!({ "categoryId": category });
                Ok(("catalog.catalog-item.category-removed", payload))
            }
            _ => {
                let payload = json!({ "tags": self.tags(&state.tags)? });
                Ok(("catalog.catalog-item.tags-set", payload))
            }
        })
    }
}

/// The candidate once its edit left the item in this state.
pub fn edited(candidate: &mut Candidate, state: &State) {
    candidate.set("status", state.status);
    candidate.set("blueprint_id", state.blueprint.clone());
    candidate.set("category_ids", state.categories.clone());
    candidate.set("tags", state.tags.clone());
    candidate.end(Outcome::Succeeded, None);
}

/// `normalizeTags`.
fn normal(tags: Vec<String>) -> Result<Vec<String>, Refusal> {
    let collation = Collation::new().map_err(|_| Refusal::from(INVALID))?;
    let mut tags = unique(tags.iter().map(String::as_str));
    sort(&mut tags, collation);
    Ok(tags)
}

//! Plans and fixed statements for Discovery's Catalog category projection.
//! The caller owns the target transaction, ordering and checkpointing.

pub mod apply;
mod envelope;
mod items;
mod localized;

pub use envelope::{CatalogTransportEvent, DecodeError};

#[derive(Debug, PartialEq, Eq)]
pub struct Snapshot {
    pub key: String,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub parent_category_id: Option<String>,
    pub display_order: i32,
}

#[derive(Debug, PartialEq, Eq)]
pub enum CategoryStatus {
    Active,
    Deprecated,
    Archived,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ItemStatus {
    Active,
    Archived,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Write {
    /// Insert draft, updating only the snapshot and time on conflict.
    UpsertDraftCategory(Snapshot),
    /// Update the existing snapshot and time without changing status.
    ReviseCategory(Snapshot),
    SetCategoryStatus(CategoryStatus),
    /// Insert draft with empty memberships; on conflict touch only the time.
    UpsertDraftItem,
    AppendCategory(String),
    /// Remove every match without reordering survivors.
    RemoveAllCategory(String),
    SetItemStatus(ItemStatus),
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refresh<'a> {
    None,
    Category(&'a str),
    CategoryAndDirectChildren(&'a str),
    CurrentMembershipsOfItem(&'a str),
}

#[derive(Debug, PartialEq, Eq)]
pub struct Plan {
    /// Category or item ID as determined by the write variant.
    pub id: String,
    pub recorded_at: String,
    pub write: Write,
}

#[derive(Debug, PartialEq, Eq)]
pub struct CategoryRedirect<'a> {
    pub category_id: &'a str,
    pub previous_slug: &'a str,
    pub next_slug: &'a str,
    pub updated_at: &'a str,
}

impl Plan {
    pub fn refresh(&self) -> Refresh<'_> {
        match &self.write {
            Write::UpsertDraftCategory(_) => Refresh::Category(&self.id),
            Write::ReviseCategory(_) | Write::SetCategoryStatus(_) => {
                Refresh::CategoryAndDirectChildren(&self.id)
            }
            Write::UpsertDraftItem => Refresh::None,
            Write::AppendCategory(id) | Write::RemoveAllCategory(id) => Refresh::Category(id),
            Write::SetItemStatus(_) => Refresh::CurrentMembershipsOfItem(&self.id),
        }
    }

    /// Resolve against the category slug read *before* applying the revision.
    pub fn redirect<'a>(&'a self, previous_slug: Option<&'a str>) -> Option<CategoryRedirect<'a>> {
        let Write::ReviseCategory(snapshot) = &self.write else {
            return None;
        };
        let previous_slug = previous_slug.filter(|s| !s.is_empty() && *s != snapshot.slug)?;
        Some(CategoryRedirect {
            category_id: &self.id,
            previous_slug,
            next_slug: &snapshot.slug,
            updated_at: &self.recorded_at,
        })
    }
}

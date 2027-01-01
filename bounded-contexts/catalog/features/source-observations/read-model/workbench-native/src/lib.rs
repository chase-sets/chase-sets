//! The Catalog's integration workbench, as the TypeScript puts it together
//! (`source-observations/ui/primary-workbench-*.ts`): what an address selects, and the document an
//! operator's page is told. Nothing here reads a database or contacts anybody. The routes hand in
//! what they read.

mod actions;
mod audit;
mod authoring;
mod candidates;
pub mod context;
pub mod daily;
pub mod evidence;
mod flow;
mod governance;
mod health;
pub mod jobs;
pub mod lists;
mod mapping;
mod observations;
pub mod options;
pub mod page;
mod providers;
pub mod record;
mod recovery;
mod review;
pub mod scope;
mod selected;
pub mod selection;
mod support;
pub mod surface;
mod sync;
mod validation;
mod workset;

/// What JavaScript takes for true of a text that may be missing: one that is not empty.
pub(crate) fn truthy(text: &Option<String>) -> Option<&str> {
    text.as_deref().filter(|text| !text.is_empty())
}

#[cfg(test)]
mod tests;

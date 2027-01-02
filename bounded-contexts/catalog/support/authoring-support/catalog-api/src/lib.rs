//! The routes operators author the Catalog's Dimensions, Fields, Components, Blueprints, Categories,
//! items, display templates, reference data and product contents with, those they decide about other
//! names and mappings with, those they give products their sizes with, and those they follow the
//! Catalog's sets and bulk changes with, for the platform API's native host, and what their agents read
//! of all that. README.md lists them and the database access they need.

mod acceptance;
pub mod agents;
mod aliases;
mod attention;
mod attention_queue;
mod authored;
mod authoring;
mod batches;
mod blueprints;
mod bulk;
mod candidate;
mod categories;
mod command;
mod components;
mod contents;
pub mod counts;
mod coverage;
pub mod creating;
pub mod dates;
mod dimensions;
mod discoveries;
mod fields;
pub mod first_contents;
pub mod first_profiles;
pub mod first_records;
mod held;
mod impact;
mod import_changes;
mod import_unit;
mod imports;
#[cfg(test)]
mod incumbent_tests;
mod item;
mod items;
mod jobs;
mod keys;
mod lines;
mod mappings;
mod measure_impact;
mod measure_sent;
pub mod measures;
mod observation;
mod observations;
mod order;
mod profile;
mod profile_edit;
mod profile_rules;
mod profile_sections;
mod profiles;
mod publishing;
mod queue;
mod references;
mod repointing;
mod review_jobs;
mod reviewing;
mod reviews;
mod revised;
mod routes;
mod schedule;
mod scope_promotion;
mod scope_states;
mod scopes;
mod sent;
mod set_imports;
mod structure;
mod table;
mod templates;
mod text;
mod uses;

pub use routes::{CONTEXT, PROJECTIONS};

/// What a job of Catalog that writes items and reference data without a request decides with.
pub mod decisions {
    pub use crate::{
        Refused,
        candidate::{joined, member},
        command::{Event, Record},
        counts,
        item::{About, Command, Fallback, Item, Key, Target},
        observation::{Unread, status},
        order::{compare, sorted_unique},
        references::{record_created, type_created},
        text::{locale, localized},
    };
    pub use chase_sets_catalog_authoring_jobs_runner::extension::Blueprint;
}

/// What the other crates that answer routes of this context share with this one.
pub mod requests {
    pub use crate::{
        Stop,
        attention_queue::{
            LISTED as ATTENTION_QUEUE, Observed, Window, told as attention_queue, unknown_kind,
        },
        authoring::told as authoring_model,
        batches::{
            add as add_batch, completed as completed_batch, importing_again,
            lock as lock_importing_again, lock_ledger, overlap as batch_overlap,
            under_way as batch_under_way,
        },
        command::not_stored,
        impact::{Scope, Use},
        import_changes::UNSUPPORTED,
        imports::{active as active_imports, recent as recent_imports, run as sync_run, under_way},
        item::is_truthy,
        observations::{candidates, list as observations, promotion_outcome},
        profile::{IMPORT, Selector, Unit, Version, stored_mapping},
        profile_rules::{FLOWS, Fault, contract_faults},
        profiles::{Named, activate, all as profile_reviews, references},
        queue::context as job_context,
        review_jobs::{Asked, Reapplied, import, named, promote, scope},
        schedule::list as refresh_schedules,
        scope_states::read as sync_scope,
        scopes::{NOT_FOUND as NO_SCOPE_RECORD, one as scope_record},
        sent::{any, id, without_nul},
    };
}

use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_event_store::{DbError, StoreError};
use http::StatusCode;

/// The context, as events, databases and counters name it.
const NAME: &str = "catalog";

/// A request that asks for what cannot be done, and what its caller is told about it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Refused(pub String);

impl Refused {
    fn answer(&self) -> Answer {
        Answer::error(StatusCode::BAD_REQUEST, "validation_failed", &self.0)
    }
}

fn must(holds: bool, told: &str) -> Result<(), Refused> {
    holds.then_some(()).ok_or_else(|| Refused(told.to_owned()))
}

/// Why a request was not carried out: what its caller is told, or a failure that is only logged.
#[derive(Debug)]
pub enum Stop {
    Told(Answer),
    Failed(Failed),
}

impl From<Refused> for Stop {
    fn from(refused: Refused) -> Self {
        Self::Told(refused.answer())
    }
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl From<StoreError> for Stop {
    fn from(error: StoreError) -> Self {
        Self::Failed(error.into())
    }
}

impl From<DbError> for Stop {
    fn from(error: DbError) -> Self {
        Self::Failed(error.into())
    }
}

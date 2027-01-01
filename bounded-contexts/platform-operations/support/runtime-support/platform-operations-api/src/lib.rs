//! What Platform Operations tells operators of the work that waits for them, what they do about it, and what
//! people say of the site, for the platform API's native host. README.md lists the routes, those left to
//! the TypeScript, and the database access they need.

/// `projectionGroupRowsIncompleteSql` of the group `$3` of the context `$2`, whose checkpoints are `$4`: whether its
/// rows can miss something, because they are not complete yet, are written again or were lost in a crash.
macro_rules! rows_incomplete {
    () => {
        "(NOT EXISTS (
    SELECT 1
    FROM event_projection_group_generations AS generation
    WHERE generation.target_context_name = $2
      AND generation.projection_name = $3
      AND generation.state = 'active'
  ) OR EXISTS (
    SELECT 1
    FROM unnest($4::text[]) AS requested(checkpoint_key)
    LEFT JOIN event_subscription_checkpoints AS checkpoint
      ON checkpoint.checkpoint_key = requested.checkpoint_key
    LEFT JOIN event_projection_recovery_markers AS recovery
      ON recovery.projection_kind = 'subscription'
     AND recovery.projection_key = requested.checkpoint_key
    WHERE CASE
      WHEN checkpoint.last_global_position > 0
        THEN recovery.last_global_position IS NULL OR recovery.last_global_position < checkpoint.last_global_position
      ELSE recovery.last_global_position IS NULL AND (
      SELECT application.updated_at
      FROM event_subscription_applications AS application
      WHERE application.projection_key = requested.checkpoint_key AND application.status = 'applied'
      ORDER BY application.updated_at
      LIMIT 1
    ) IS NOT NULL
    END
  ))"
    };
}

mod actions;
pub mod agents;
mod alerts;
mod attachment_store;
mod attachments;
mod attention;
mod cases;
mod comparisons;
mod decisions;
mod doc_reviews;
mod endings;
mod evidence;
mod evidence_access;
mod feedback;
mod flows;
#[cfg(test)]
mod incumbent_tests;
mod list;
mod moderation;
mod operators;
mod orders;
mod participants;
mod parties;
mod policies;
pub mod policy_console;
mod policy_values;
mod queue;
mod remedies;
mod remedy_offers;
mod remedy_policy;
mod remedy_rules;
mod remedy_terms;
mod reported;
mod returned;
mod routes;
mod saying;
mod steps;
mod whole;

/// What the attention queue, which `platform-control` answers, tells of the work here.
pub use feedback::list as platform_feedback;
pub use policies::GOVERNED as POLICIES;
pub use queue::waiting as waiting_cases;
pub use reported::list as reported_content;
pub use routes::{CONTEXT, PROJECTIONS, photos_left};

/// The context, as events, databases and counters name it.
const NAME: &str = "platform-operations";

//! Recovery of a natively hosted group: the incumbent's
//! `rebuildProjectionGroup` (bounded-context-runtime/projection-groups.ts) as
//! one leased step per call. A reset starts a rebuilding generation and clears
//! the subscription's checkpoint, ledger, recovery marker, cascade progress and
//! open errors in one transaction, with the group's own table reset if it has
//! one; replay passes then refill the read model; the pass that finds the
//! subscription caught up settles (replay-only) or cuts over (generation
//! cutover) the generation and saves the revision. Each statement matches the incumbent's.

/// The group's generation row, locked for the reset decision.
pub const GENERATION: &str = "SELECT state, rebuilding_generation, target_projection_revision, started_at::text FROM event_projection_group_generations WHERE target_context_name = $1 AND projection_name = $2 FOR UPDATE";
/// The revision the group last finished at.
pub const REVISION: &str = "SELECT projection_revision FROM event_projection_group_revisions WHERE target_context_name = $1 AND projection_name = $2 FOR UPDATE";
/// `startProjectionGroupGenerationRebuild`, without an operation id.
pub const START_REBUILD: &str = "INSERT INTO event_projection_group_generations AS generation (target_context_name, projection_name, active_generation, rebuilding_generation, target_projection_revision, previous_generation, previous_generation_retain_until, state, operation_id, started_at, cutover_at, updated_at) VALUES ($1, $2, 1, 2, $3, NULL, NULL, 'rebuilding', NULL, clock_timestamp(), NULL, now()) ON CONFLICT (target_context_name, projection_name) DO UPDATE SET rebuilding_generation = GREATEST(generation.active_generation, COALESCE(generation.rebuilding_generation, generation.active_generation)) + 1, state = 'rebuilding', target_projection_revision = EXCLUDED.target_projection_revision, operation_id = EXCLUDED.operation_id, started_at = GREATEST(EXCLUDED.started_at, generation.started_at + interval '1 microsecond'), cutover_at = NULL, updated_at = EXCLUDED.updated_at RETURNING rebuilding_generation";
/// `deleteSubscriptionCheckpoint`: refuses a checkpoint a newer fence wrote.
pub const DELETE_CHECKPOINT: &str = "DELETE FROM event_subscription_checkpoints WHERE checkpoint_key = $1 AND ($2::bigint IS NULL OR lease_fencing_token IS NULL OR $2::bigint >= lease_fencing_token)";
pub const CHECKPOINT_REMAINS: &str =
    "SELECT EXISTS (SELECT FROM event_subscription_checkpoints WHERE checkpoint_key = $1)";
pub const DELETE_APPLICATIONS: &str = "DELETE FROM event_subscription_applications WHERE projection_key = $1 AND ($2::bigint IS NULL OR lease_fencing_token IS NULL OR $2::bigint >= lease_fencing_token)";
pub const DELETE_MARKER: &str = "DELETE FROM event_projection_recovery_markers WHERE projection_kind = 'subscription' AND projection_key = $1";
pub const DELETE_CASCADE: &str =
    "DELETE FROM event_projection_cascade_progress WHERE projection_key = $1";
pub const RESOLVE_BLOCKED: &str = "UPDATE event_projection_blocked_streams SET state = 'resolved', updated_at = now() WHERE projection_key = $1 AND state IN ('blocked', 'retrying')";
pub const RESOLVE_POISON: &str = "UPDATE event_projection_poison_events SET state = 'resolved', resolved_at = now(), last_seen_at = now() WHERE projection_key = $1 AND state IN ('blocked', 'retrying')";
/// For a subscription whose checkpoint is absent or still at 0: whether a crash
/// emptied rows it had applied, which only a missing recovery marker beside an
/// applied event shows (`loadSubscriptionRecoveryState`). If nothing was applied
/// it writes the zero marker (`writeZeroSubscriptionRecoveryMarker`), so the
/// marker is there before the first event is. One statement reads one snapshot.
pub const ZERO_CHECKPOINT_LOST: &str = "WITH applied AS MATERIALIZED (SELECT (SELECT application.updated_at FROM event_subscription_applications AS application WHERE application.projection_key = $1 AND application.status = 'applied' ORDER BY application.updated_at LIMIT 1) IS NOT NULL AS found), written AS (INSERT INTO event_projection_recovery_markers (projection_kind, projection_key, last_global_position, updated_at) SELECT 'subscription', $1::text, 0, now() FROM applied WHERE NOT found AND NOT EXISTS (SELECT FROM event_subscription_checkpoints WHERE checkpoint_key = $1 AND last_global_position > 0) ON CONFLICT (projection_kind, projection_key) DO NOTHING) SELECT found AND NOT EXISTS (SELECT FROM event_projection_recovery_markers WHERE projection_kind = 'subscription' AND projection_key = $1) FROM applied";
/// The incumbent completes no rebuild while a stream is blocked.
pub const BLOCKED: &str = "SELECT COUNT(*) FROM event_projection_blocked_streams WHERE projection_key = $1 AND state IN ('blocked', 'retrying')";
/// `settleProjectionGroupGeneration` for a rebuild token (replay-only groups):
/// the rebuilding generation and its start time.
pub const SETTLE: &str = "UPDATE event_projection_group_generations AS generation SET active_generation = generation.rebuilding_generation, rebuilding_generation = NULL, state = 'active', cutover_at = now(), updated_at = now() WHERE generation.target_context_name = $1 AND generation.projection_name = $2 AND generation.state = 'rebuilding' AND generation.rebuilding_generation = $3 AND generation.started_at = $5::text::timestamptz AND generation.target_projection_revision = $4";
/// `completeProjectionGroupGenerationRebuild` for a rebuild token (generation-cutover
/// groups), without an operation id: same parameters as `SETTLE`.
pub const COMPLETE_CUTOVER: &str = "UPDATE event_projection_group_generations AS generation SET previous_generation = generation.active_generation, previous_generation_retain_until = now() + interval '7 days', active_generation = generation.rebuilding_generation, rebuilding_generation = NULL, state = 'active', operation_id = NULL, cutover_at = now(), updated_at = now() WHERE generation.target_context_name = $1 AND generation.projection_name = $2 AND generation.state = 'rebuilding' AND generation.rebuilding_generation = $3 AND generation.started_at = $5::text::timestamptz AND generation.target_projection_revision = $4";
/// For the group's own reset only, until its transaction ends: the session's
/// schema alone, so the tables it creates land there rather than in the
/// explicitly listed `pg_catalog`. Name lookup is unchanged, since PostgreSQL
/// searches `pg_catalog` first when the path omits it.
pub const RESET_PATH: &str = "SELECT set_config('search_path', format('%I', $1::text), true)";
/// `resolveTruncateResetGroups`'s foreign keys, narrowed to the tables outside
/// `$1` that reference one of `$1`. The incumbent resets the groups owning
/// such tables with this one; a native reset refuses instead. Names are
/// `regclass` text under the reset's search path, as the incumbent reads them.
pub const TRUNCATE_DEPENDENTS: &str = "SELECT conrelid::regclass::text FROM pg_constraint WHERE contype = 'f' AND confrelid::regclass::text = ANY($1::text[]) AND NOT (conrelid::regclass::text = ANY($1::text[]))";
/// `saveProjectionGroupRevision`.
pub const SAVE_REVISION: &str = "INSERT INTO event_projection_group_revisions (target_context_name, projection_name, projection_revision, updated_at) VALUES ($1, $2, $3, now()) ON CONFLICT (target_context_name, projection_name) DO UPDATE SET projection_revision = EXCLUDED.projection_revision, updated_at = EXCLUDED.updated_at";

/// How a group resets, as its manifest's `resetStrategy` declares. Each starts a
/// rebuilding generation and replays into the read model in place; they differ
/// in the group's own reset step and in how the rebuild completes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reset {
    /// `replay-only`: no table reset; completion settles the generation.
    ReplayOnly,
    /// `generation-cutover`: the group's own reset runs in the reset
    /// transaction, and completion keeps the previous generation for 7 days.
    GenerationCutover,
    /// `truncate-owned-tables`: the group's own reset truncates its tables in
    /// the reset transaction (see `postgres::truncate_owned_tables`), and
    /// completion settles the generation as replay-only does.
    TruncateOwnedTables,
}

impl Reset {
    /// The statement that completes a rebuild of this kind.
    pub fn complete_sql(self) -> &'static str {
        match self {
            Self::ReplayOnly | Self::TruncateOwnedTables => SETTLE,
            Self::GenerationCutover => COMPLETE_CUTOVER,
        }
    }
}

/// The locked generation row and stored revision, as read under the lease.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupState {
    pub generation: Option<Generation>,
    pub revision: Option<i32>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Generation {
    pub state: String,
    pub rebuilding: Option<i64>,
    pub target_revision: Option<i32>,
    /// The rebuild token's start time; with the generation it names one rebuild.
    pub started_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// Healthy at this revision: nothing to recover.
    Current,
    /// Start a rebuild toward this revision and clear the subscription.
    Reset,
    /// Continue this revision's rebuild into the generation.
    Replay(i64),
    /// Another build owns the group, or its state needs an operator: hand back.
    Refuse,
}

/// The incumbent's `projectionRecoveryOwned` and `syncProjectionGroup` choice for
/// the revision this build replays. Never resets a newer revision another build
/// serves or rebuilds; restarts an interrupted rebuild toward an older one. A
/// rebuild left `failed` is refused, as the worker's dispatcher refuses it: it
/// needs a handback and an operator's repair. A crash during a rebuild (its
/// recovery marker gone) restarts the rebuild, as the incumbent's runner does.
/// A missing revision row resets too: harmless for a natively recovered group.
/// A group with neither a generation row nor a revision (a new database) starts
/// its first rebuild; the dispatcher asks for recovery in exactly that state.
pub fn decide(revision: u32, state: &GroupState, recovery_required: bool) -> Step {
    let Ok(own) = i32::try_from(revision) else {
        return Step::Refuse;
    };
    if state.revision.is_some_and(|stored| stored > own) {
        return Step::Refuse;
    }
    let Some(generation) = &state.generation else {
        // A group no build has bootstrapped (a new database) starts its first
        // rebuild, as the incumbent's first sync does. A stored revision with no
        // generation row is refused.
        return if state.revision.is_none() {
            Step::Reset
        } else {
            Step::Refuse
        };
    };
    match (
        generation.state.as_str(),
        generation.rebuilding,
        generation.target_revision,
    ) {
        ("rebuilding", Some(_), Some(target)) if target > own => Step::Refuse,
        ("rebuilding", Some(_), Some(target)) if target == own && recovery_required => Step::Reset,
        ("rebuilding", Some(rebuilding), Some(target)) if target == own => Step::Replay(rebuilding),
        ("rebuilding", Some(_), Some(_)) => Step::Reset,
        ("active", None, _) if recovery_required || state.revision != Some(own) => Step::Reset,
        ("active", None, _) => Step::Current,
        _ => Step::Refuse,
    }
}

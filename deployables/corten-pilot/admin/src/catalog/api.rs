//! The catalog authoring API (`/api/catalog`), as the signed-in staff member. Types hold only the
//! fields the screens read; they are also the screens' JSON for data clients.
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};

use corten::{
    http::{StatusCode, header},
    prelude::ToJson,
};

use crate::api::{ApiError, Caller, Method, segment};
use platform::receipt::Receipt;

const CATALOG: &str = "catalog";
const API: &str = "/api/catalog";

/// A page of a list (`ListResponse`).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct List<T> {
    pub items: Vec<T>,
    #[serde(default)]
    pub total: u32,
}

/// A record another one names, as the lists of blueprints, categories, components, dimensions and
/// fields give it: what a form offers it by.
#[derive(Clone, Debug, Deserialize)]
pub struct Named {
    #[serde(alias = "blueprint_id", alias = "category_id", alias = "component_id", alias = "dimension_id", alias = "field_id")]
    pub id: String,
    pub key: String,
    pub name: String,
    pub status: String,
}

/// The Catalog API's `Dimension`, the fields shown.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Dimension {
    pub dimension_id: String,
    pub key: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub value_kind: String,
    /// `exact` or `or-better`; a dimension recorded before the choice is `exact`.
    #[serde(default = "exact")]
    pub option_matching: String,
    pub status: String,
    pub updated_at: String,
}

fn exact() -> String {
    "exact".into()
}

/// `CatalogScopeRecordDetail` (features/scope-registry/ui/contracts.ts), the fields the scopes list
/// and a scope's page show.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct ScopeRecord {
    pub scope_record_id: String,
    /// The Reference Record the scope is (its language editions' aliases target it).
    #[serde(default)]
    pub reference_record_id: String,
    pub product_domain: String,
    pub scope_kind: String,
    pub name: String,
    /// The product line and series the scope sits under (a set's, an expansion's), none for the
    /// levels above.
    #[serde(default)]
    pub product_line_scope_record_id: Option<String>,
    #[serde(default)]
    pub series_scope_record_id: Option<String>,
    #[serde(default)]
    pub official_set_code: Option<String>,
    #[serde(default)]
    pub language_editions: Vec<String>,
    pub lifecycle_status: String,
    pub updated_at: String,
    /// Whether the scope can promote Catalog Items yet, as the API derives it from the lifecycle.
    pub promotion_readiness: Promotion,
    /// Whether the record changed lately, as the API measures it against its generation time.
    pub sync_freshness: Sync,
}

/// Whether a scope's canonical record can promote Catalog Items yet (`CatalogScopePromotionReadiness`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "lowercase")]
pub enum Promotion {
    Unpublished,
    Live,
    Deprecated,
    Archived,
}

/// Whether a scope's record changed in the API's stale window (`CatalogScopeSyncFreshness`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "lowercase")]
pub enum Sync {
    Fresh,
    Stale,
}

/// A scope with its language editions and journey (`CatalogScopeJourneyResponse`,
/// `GET /scope-records/{id}/journey`): the Catalog API composes both, so a page draws them as given.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeJourney {
    pub scope: ScopeRecord,
    /// The editions to review; none when the scope has one edition or none.
    #[serde(default)]
    pub language_editions: Option<EditionReview>,
    /// Whether the alias review could not be read (the editions then carry no candidates).
    #[serde(default)]
    pub language_edition_review_failed: bool,
    pub overview: JourneyOverview,
}

/// `CatalogScopeLanguageEditionReviewReadModel`: the canonical edition first.
#[derive(Clone, Debug, Deserialize)]
pub struct EditionReview {
    pub editions: Vec<EditionSummary>,
}

/// `CatalogScopeLanguageEditionSummary`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditionSummary {
    pub language_code: String,
    pub is_canonical: bool,
    pub link_state: EditionLinkState,
    #[serde(default)]
    pub pending_candidates: Vec<AliasCandidate>,
    #[serde(default)]
    pub accepted_candidates: Vec<AliasCandidate>,
}

/// `CatalogScopeLanguageEditionLinkState`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EditionLinkState {
    Linked,
    PendingReview,
    NotYetObserved,
}

/// `CatalogScopeJourneyOverviewReadModel`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JourneyOverview {
    pub condition: JourneyCondition,
    pub stages: Vec<JourneyStage>,
    pub edition_count: usize,
    pub linked_edition_count: usize,
    pub pending_candidate_count: usize,
    /// The scope's cards; none from a Catalog API of the release before they were counted.
    #[serde(default)]
    pub cards: Option<CandidateCounts>,
    /// Whether the scope has cards and none of them waits for anything.
    #[serde(default)]
    pub complete: bool,
    pub promotion_readiness: Promotion,
    pub sync_freshness: Sync,
}

/// `CatalogScopeCandidateCounts`: the scope's card candidates by what they still wait for,
/// without the candidate that describes the set itself.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, ToJson)]
pub struct CandidateCounts {
    pub total: usize,
    pub ready: usize,
    pub blocked: usize,
    pub stale: usize,
    pub promoted: usize,
}

/// `CatalogScopeJourneyCondition`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum JourneyCondition {
    Empty,
    PartialFailure,
    Blocked,
    Conflict,
    ProjectionLag,
    Ready,
}

/// `CatalogScopeJourneyStage`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
pub struct JourneyStage {
    pub key: JourneyStageKey,
    pub status: JourneyStageStatus,
}

/// `CatalogScopeJourneyStageKey`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JourneyStageKey {
    Coverage,
    Sync,
    Jobs,
    Candidates,
    Promotion,
}

/// `CatalogScopeJourneyStageStatus`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JourneyStageStatus {
    Complete,
    Current,
    Upcoming,
    Blocked,
}

/// A page of Scope Records (`CatalogScopeRecordListResponse`): the page, the filtered total and the
/// language editions across every page of that filter.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ScopePage {
    pub items: Vec<ScopeRecord>,
    #[serde(default)]
    pub total: u32,
    #[serde(default)]
    pub facets: ScopeFacets,
}

/// The list's facets.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeFacets {
    #[serde(default)]
    pub language_editions: Vec<String>,
}

/// A scope's provider coverage (`ScopeCoverageMatrix`, features/provider-scope-mapping): each
/// provider's state for the scope and the mapping it was computed from.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Coverage {
    pub lifecycle_status: String,
    pub providers: Vec<CoverageRow>,
}

/// `ScopeCoverageProviderRow`: `state` is `not-offered`, `available`, `mapped`, `synced` or
/// `settled`.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct CoverageRow {
    pub provider_key: String,
    #[serde(default)]
    pub unit_key: Option<String>,
    pub state: String,
    #[serde(default)]
    pub mapping: Option<CoverageMapping>,
    /// The mapping of each of the provider's units. A Catalog API of the release before names none.
    #[serde(default)]
    pub mappings: Vec<CoverageMapping>,
    /// The units the scope needs from this provider that have no mapping yet.
    #[serde(default)]
    pub units_without_mapping: Vec<String>,
    #[serde(default)]
    pub synced_observations: u64,
    #[serde(default)]
    pub promoted_observations: u64,
}

/// The mapping a coverage row's state comes from (`ProviderScopeMappingCandidateSummary`).
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct CoverageMapping {
    pub mapping_id: String,
    #[serde(default)]
    pub unit_key: Option<String>,
    #[serde(default)]
    pub review_status: Option<String>,
    pub confidence: String,
    #[serde(default)]
    pub disposition: Option<String>,
    #[serde(default)]
    pub disposition_reason: Option<String>,
}

/// The alias review read model (`CatalogAliasReviewReadModel`): the candidates, and the counts and
/// coverage the all-scopes review on the scopes list shows (a scope's page reads only candidates).
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct AliasReview {
    pub candidates: Vec<AliasCandidate>,
    #[serde(default)]
    pub counts: AliasCounts,
    #[serde(default)]
    pub coverage: AliasCoverage,
}

/// `CatalogAliasReviewCounts`, the ones the review shows.
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct AliasCounts {
    pub total: u64,
    pub accepted: u64,
    pub auto_accepted: u64,
    pub needs_review: u64,
    pub auto_accept_eligible: u64,
    pub warned: u64,
}

/// `CatalogAliasCoverageReadModel`'s counters.
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct AliasCoverage {
    pub cards_with_accepted_english_alias: u64,
    pub cards_with_only_species_aliases: u64,
    pub cards_needing_review: u64,
    pub expansions_and_series_needing_review: u64,
}

/// `CatalogAliasReviewCandidateSummary`, the fields a scope's page shows.
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct AliasCandidate {
    pub alias_hash: String,
    pub target_kind: String,
    #[serde(default)]
    pub target_id: Option<String>,
    /// The Source Observation the candidate came from, when it came from one.
    #[serde(default)]
    pub observation_id: Option<String>,
    pub native_printed_name: String,
    pub proposed_alias: String,
    pub alias_language_code: String,
    pub confidence: String,
    #[serde(default)]
    pub alias_type: String,
    #[serde(default)]
    pub source_category: String,
    #[serde(default)]
    pub provider_key: String,
    /// `generated-translation`, `low-confidence-evidence`, `never-official-source`,
    /// `indonesian-id-not-english`.
    #[serde(default)]
    pub warnings: Vec<String>,
    /// Operator-readable evidence lines (never raw provider bodies).
    #[serde(default)]
    pub evidence: Vec<EvidenceLine>,
    pub review_status: String,
    pub auto_accept: AutoAccept,
    /// `alias.accept`, `alias.reject`, `alias.defer`, `alias.revoke`.
    #[serde(default)]
    pub available_actions: Vec<String>,
    /// Pending, so it may be picked for a bulk command.
    #[serde(default)]
    pub reviewable: bool,
}

impl AliasCandidate {
    /// The entity whose audit timeline the candidate's evidence link opens, as a kind and an id
    /// (admin-web's alias review row): its Source Observation, else the Catalog Item it targets,
    /// else the alias itself.
    pub fn evidence_target(&self) -> (&'static str, &str) {
        let observation = self.observation_id.as_deref().filter(|id| !id.is_empty());
        let item = self.target_id.as_deref().filter(|id| !id.is_empty() && self.target_kind == "catalog-item");
        match (observation, item) {
            (Some(id), _) => ("source-observation", id),
            (None, Some(id)) => ("catalog-item", id),
            (None, None) => ("alias", &self.alias_hash),
        }
    }
}

/// `CatalogAliasReviewEvidenceLine`.
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceLine {
    pub label: String,
    pub value: String,
}

/// Why a pending candidate did not auto-accept (`CatalogAliasReviewAutoAcceptEligibility`).
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct AutoAccept {
    /// A pending candidate the governance policy would auto-accept.
    #[serde(default)]
    pub eligible: bool,
    #[serde(default)]
    pub reasons: Vec<String>,
}

/// A page of a scope's candidate review jobs (`CatalogMergeCandidateBulkJobPage`): `cursor` is
/// the next (older) page's, none on the last.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct ReviewJobs {
    pub items: Vec<ReviewJob>,
    #[serde(default)]
    pub cursor: Option<String>,
}

/// `CatalogMergeCandidateBulkJob`: a promote or defer job over a scope's candidates.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct ReviewJob {
    pub job_id: String,
    /// `merge-candidate-promote` or `merge-candidate-defer`.
    pub kind: String,
    /// `queued`, `running`, `completed`, `failed` or `cancelled`.
    pub status: String,
    pub progress: ReviewProgress,
    /// What a cancelled job did and what it left.
    #[serde(default)]
    pub cancellation: Option<ReviewCancellation>,
    #[serde(default)]
    pub result: Option<ReviewResult>,
    #[serde(default)]
    pub error_message: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct ReviewProgress {
    pub completed: u64,
    pub total: u64,
    /// What a running job's finished candidates came to. Its result says so once it ends.
    #[serde(default)]
    pub counts: Option<ReviewCounts>,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct ReviewCounts {
    pub promoted: u64,
    pub deferred: u64,
    pub skipped_not_eligible: u64,
    pub failed: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct ReviewCancellation {
    pub done: u64,
    pub left: u64,
}

/// `CatalogMergeCandidateBulkJobResult`: the terminal counts, and each candidate's outcome.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct ReviewResult {
    pub promoted: u64,
    pub deferred: u64,
    pub skipped_not_eligible: u64,
    pub failed: u64,
    #[serde(default)]
    pub outcomes: Vec<ReviewOutcome>,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct ReviewOutcome {
    pub status: String,
    #[serde(default)]
    pub catalog_item_id: Option<String>,
    /// Why it failed, or was skipped.
    #[serde(default)]
    pub reason: Option<String>,
}

/// `CatalogScopePromotionResponse` (`/source-observations/scopes/{id}/promotion`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopePromotion {
    pub promotion: Option<PromotionRun>,
    /// The promoted cards that need another promotion; none from a Catalog API of the release before they were counted.
    #[serde(default)]
    pub newer_cards: u64,
    /// Whether an import of the scope is queued or running, until whose end the API refuses a promotion.
    #[serde(default)]
    pub importing: bool,
}

/// `CatalogScopePromotion`: a scope's promotion that is queued or running, or else its last one, whoever
/// started it.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct PromotionRun {
    pub status: PromotionStatus,
    pub completed: u64,
    pub total: u64,
    /// The candidates it could not promote so far.
    pub failed: u64,
    /// While it is queued: the review jobs, of any scope, that run before it.
    pub ahead: u64,
    /// Its id when the viewer started it, who then has it in the page's job list.
    pub own_job_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "kebab-case")]
pub enum PromotionStatus {
    Queued,
    Running,
    Completed,
    Failed,
    Cancelled,
}

impl PromotionRun {
    /// Whether it still waits or runs, so another one would only wait behind it.
    pub fn is_open(&self) -> bool {
        matches!(self.status, PromotionStatus::Queued | PromotionStatus::Running)
    }
}

/// How far the promotion of the scope `id` is and how many of its promoted cards need another one: none before its first
/// one, and none when it can't be read, where a page says what it says without it (a Catalog API of the release before
/// has no such read).
pub async fn scope_promotion(caller: &Caller<'_>, id: &str) -> ScopePromotion {
    let rest = format!("/scopes{}", under(id, &["promotion"]));
    match caller.read_at::<ScopePromotion>(Kind::SourceObservations, &rest).await {
        Ok(read) => read,
        Err(error) => {
            tracing::warn!("how far a scope's promotion is could not be read: {error}");
            ScopePromotion::default()
        }
    }
}

/// The Catalog attention queue (`CatalogAttentionQueueReadModel`, features/attention-queue): one
/// window of the items that need an operator, most important first, with the API's counts of every
/// kind's whole cohort, whether each count is exact or a lower bound, and where the window sits in
/// each kind. The kinds and severities are closed sets, so an answer with another one, or without
/// its coverage, does not read and the page says the queue is unavailable, as admin-web's
/// `resolveCatalogAttentionQueueResult` does.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct AttentionQueue {
    pub generated_at: String,
    /// Only a complete zero: no work anywhere and every count exact.
    pub empty: bool,
    pub items: Vec<AttentionItem>,
    pub counts: AttentionCounts,
    pub count_basis: CountBasis,
    pub coverage: AttentionCoverage,
    pub window: AttentionWindow,
}

impl AttentionQueue {
    /// Nothing counted while a source could not be fully checked: unknown work, not an empty queue.
    pub fn incomplete_zero(&self) -> bool {
        self.counts.total == 0 && self.count_basis.total == TotalKind::LowerBound
    }
}

/// `CatalogAttentionTotalKind`: a count is the whole cohort, or a lower bound when a source (the
/// import jobs' snapshot) could not be fully checked.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "kebab-case")]
pub enum TotalKind {
    Exact,
    LowerBound,
}

/// `CatalogAttentionQueueCountBasis`: which counts are lower bounds.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct CountBasis {
    pub total: TotalKind,
    pub by_severity: BasisBySeverity,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct BasisBySeverity {
    pub critical: TotalKind,
    pub warning: TotalKind,
    pub info: TotalKind,
}

/// `CatalogAttentionQueueWindow`: the kind paged (none for the summary of every kind), and where.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct AttentionWindow {
    pub kind: Option<AttentionKind>,
    pub offset: u64,
    pub limit: u64,
}

/// `CatalogAttentionQueueCoverage`: each kind's window inside its cohort.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "kebab-case")]
pub struct AttentionCoverage {
    pub unmapped_scope: KindCoverage,
    pub merge_conflict: KindCoverage,
    pub provider_health: KindCoverage,
    pub import_job: KindCoverage,
    pub alias_candidate: KindCoverage,
    pub stale_scope_sync: KindCoverage,
    /// None from an API that does not count this kind yet, as while a release rolls out.
    #[serde(default)]
    pub missing_required_field: Option<KindCoverage>,
}

impl AttentionCoverage {
    /// Each kind with its coverage, in the queue's order (`CATALOG_ATTENTION_ITEM_KINDS`).
    pub fn kinds(&self) -> impl Iterator<Item = (AttentionKind, &KindCoverage)> {
        [
            (AttentionKind::UnmappedScope, &self.unmapped_scope),
            (AttentionKind::MergeConflict, &self.merge_conflict),
            (AttentionKind::ProviderHealth, &self.provider_health),
            (AttentionKind::ImportJob, &self.import_job),
            (AttentionKind::AliasCandidate, &self.alias_candidate),
            (AttentionKind::StaleScopeSync, &self.stale_scope_sync),
        ]
        .into_iter()
        .chain(self.missing_required_field.iter().map(|c| (AttentionKind::MissingRequiredField, c)))
    }
}

/// `CatalogAttentionKindCoverage`: a kind's count, whether it is exact, its window, how many of
/// it the window returned, and where its next page starts (none when the counted cohort ends).
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct KindCoverage {
    pub total: u64,
    pub total_kind: TotalKind,
    pub offset: u64,
    pub limit: u64,
    pub returned: u64,
    pub truncated: bool,
    pub next_offset: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct AttentionCounts {
    pub total: u64,
    pub by_severity: BySeverity,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct BySeverity {
    pub critical: u64,
    pub warning: u64,
    pub info: u64,
}

/// `CatalogAttentionItem`: its title and detail are the API's message keys and arguments.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct AttentionItem {
    pub item_key: String,
    pub kind: AttentionKind,
    pub severity: Severity,
    pub title_key: String,
    #[serde(default)]
    pub title_params: Map<String, Value>,
    pub detail_key: String,
    #[serde(default)]
    pub detail_params: Map<String, Value>,
    pub provider_key: Option<String>,
    pub unit_key: Option<String>,
    pub observed_at: String,
    pub resolution: Resolution,
    #[serde(default)]
    pub secondary_resolutions: Vec<Resolution>,
}

/// An item's resolution: a drawer (its sheet, linking to `href`) or a one-click command.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Resolution {
    pub intent: String,
    pub mode: ResolutionMode,
    pub label_key: String,
    #[serde(default)]
    pub fields: BTreeMap<String, String>,
    #[serde(default)]
    pub href: Option<String>,
    #[serde(default)]
    pub requires_reason: bool,
    /// The API's word that the item's target is missing, so its command cannot run and its sheet
    /// has no page to open.
    #[serde(default)]
    pub unavailable: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "lowercase")]
pub enum ResolutionMode {
    Command,
    Drawer,
}

/// `CatalogAttentionItemKind`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "kebab-case")]
pub enum AttentionKind {
    UnmappedScope,
    MergeConflict,
    ProviderHealth,
    ImportJob,
    AliasCandidate,
    StaleScopeSync,
    MissingRequiredField,
}

impl AttentionKind {
    /// A kind by the API's name, or none for another word.
    pub fn parse(text: &str) -> Option<Self> {
        [
            AttentionKind::UnmappedScope,
            AttentionKind::MergeConflict,
            AttentionKind::ProviderHealth,
            AttentionKind::ImportJob,
            AttentionKind::AliasCandidate,
            AttentionKind::StaleScopeSync,
            AttentionKind::MissingRequiredField,
        ]
        .into_iter()
        .find(|kind| kind.as_str() == text)
    }

    /// The kind as the API names it (the dismiss and defer commands send it back).
    pub fn as_str(self) -> &'static str {
        match self {
            AttentionKind::UnmappedScope => "unmapped-scope",
            AttentionKind::MergeConflict => "merge-conflict",
            AttentionKind::ProviderHealth => "provider-health",
            AttentionKind::ImportJob => "import-job",
            AttentionKind::AliasCandidate => "alias-candidate",
            AttentionKind::StaleScopeSync => "stale-scope-sync",
            AttentionKind::MissingRequiredField => "missing-required-field",
        }
    }
}

/// `CatalogAttentionSeverity`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Critical,
    Warning,
    Info,
}

/// `DimensionDetail`: the dimension and its options.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct DimensionDetail {
    #[serde(flatten)]
    pub dimension: Dimension,
    #[serde(default)]
    pub options: Vec<DimensionOption>,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct DimensionOption {
    pub option_id: String,
    pub code: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub label_i18n: Option<LocalizedText>,
    pub display_order: i64,
    pub numeric_value: Option<f64>,
    pub status: String,
    /// The option applies only when each of these holds, and always when there are none.
    #[serde(default)]
    pub applies_when: Vec<AppliesIds>,
}

/// A `LocalizedTextMap`: the default locale and a text per locale.
#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct LocalizedText {
    pub default_locale: String,
    pub values: BTreeMap<String, String>,
}

/// The Catalog API's `Field`.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Field {
    pub field_id: String,
    pub key: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub status: String,
    pub value_type: String,
    pub filterable: bool,
    pub searchable: bool,
    pub sortable: bool,
    pub updated_at: String,
}

/// The Catalog API's `CategoryListItem`, which the detail is too; its parent
/// is a `CategoryRef`.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Category {
    pub category_id: String,
    pub key: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub status: String,
    #[serde(default)]
    pub parent_category: Option<CategoryRef>,
    #[serde(default)]
    pub display_order: f64,
    pub updated_at: String,
}

/// The Catalog API's `Component`, the fields the list shows.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Component {
    pub component_id: String,
    pub key: String,
    pub name: String,
    pub status: String,
}

/// `ComponentDetail`: the component and its rules, with the names of what they name.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct ComponentDetail {
    pub component_id: String,
    pub key: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub status: String,
    #[serde(default)]
    pub field_rules: Vec<FieldRule>,
    #[serde(default)]
    pub dimension_rules: Vec<DimensionRule>,
    pub updated_at: String,
}

/// A component's rule that a field is set (`fieldRules[]`).
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct FieldRule {
    pub field_id: String,
    #[serde(default)]
    pub field_name: String,
    pub required: bool,
}

/// A component's rule that a dimension is picked, from which options, and when it applies.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct DimensionRule {
    pub dimension_id: String,
    #[serde(default)]
    pub dimension_name: String,
    pub required: bool,
    #[serde(default)]
    pub allowed_options: Vec<OptionCode>,
    #[serde(default)]
    pub applies_when: Vec<Applies>,
}

/// An option as a rule names it (`OptionRef`).
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct OptionCode {
    pub option_id: String,
    pub code: String,
}

/// One clause of when a dimension rule applies: that dimension is one of these options.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Applies {
    pub dimension_id: String,
    #[serde(default)]
    pub dimension_name: Option<String>,
    #[serde(default)]
    pub option_ids: Vec<String>,
    #[serde(default)]
    pub options: Vec<OptionCode>,
}

/// The Catalog API's `Blueprint`, the fields the list shows.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Blueprint {
    pub blueprint_id: String,
    pub key: String,
    pub name: String,
    pub status: String,
}

/// `BlueprintDetail`: the blueprint, its components and rules with the names of what they name,
/// and its canonical dimension order.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct BlueprintDetail {
    pub blueprint_id: String,
    pub key: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub status: String,
    #[serde(default)]
    pub components: Vec<ComponentName>,
    #[serde(default)]
    pub field_rules: Vec<FieldRule>,
    #[serde(default)]
    pub dimension_rules: Vec<DimensionRule>,
    #[serde(default)]
    pub canonical_dimension_order: Vec<DimensionName>,
    pub updated_at: String,
}

/// A component a blueprint holds (`ComponentRef`).
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct ComponentName {
    pub component_id: String,
    pub name: String,
}

/// A dimension in a blueprint's canonical order.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct DimensionName {
    pub dimension_id: String,
    #[serde(default)]
    pub dimension_name: String,
}

/// A blueprint's rules by id, as its Set dialogs start from them: the detail's, without the names.
/// The detail's admin page holds a change until the blueprint's own table has it
/// (chase-sets/chase-sets#10823), so a rule it shows is every rule the Set would replace.
#[derive(Clone, Debug, Default)]
pub struct BlueprintRules {
    pub field_rules: Vec<FieldRuleIds>,
    pub dimension_rules: Vec<DimensionRuleIds>,
    pub canonical_dimension_order: Vec<String>,
}

impl From<&BlueprintDetail> for BlueprintRules {
    fn from(blueprint: &BlueprintDetail) -> Self {
        BlueprintRules {
            field_rules: blueprint
                .field_rules
                .iter()
                .map(|r| FieldRuleIds { field_id: r.field_id.clone(), required: r.required })
                .collect(),
            dimension_rules: blueprint
                .dimension_rules
                .iter()
                .map(|r| DimensionRuleIds {
                    dimension_id: r.dimension_id.clone(),
                    required: r.required,
                    allowed_option_ids: r.allowed_options.iter().map(|o| o.option_id.clone()).collect(),
                    applies_when: r
                        .applies_when
                        .iter()
                        .map(|c| AppliesIds { dimension_id: c.dimension_id.clone(), option_ids: c.option_ids.clone() })
                        .collect(),
                })
                .collect(),
            canonical_dimension_order: blueprint.canonical_dimension_order.iter().map(|d| d.dimension_id.clone()).collect(),
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldRuleIds {
    pub field_id: String,
    #[serde(default)]
    pub required: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DimensionRuleIds {
    pub dimension_id: String,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub allowed_option_ids: Vec<String>,
    #[serde(default)]
    pub applies_when: Vec<AppliesIds>,
}

/// One clause of when a rule or an option applies, by ids.
#[derive(Clone, Debug, Default, PartialEq, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct AppliesIds {
    pub dimension_id: String,
    #[serde(default)]
    pub option_ids: Vec<String>,
}

/// The Catalog API's `ReferenceType`, which the detail is too.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct ReferenceType {
    pub reference_type_id: String,
    pub key: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub attribute_keys: Vec<String>,
    pub status: String,
    pub updated_at: String,
}
/// The Catalog API's `ReferenceRecord`, which the detail is too: its
/// attributes are a JSON object, and each relationship names another record by id.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct ReferenceRecord {
    pub reference_record_id: String,
    pub type_key: String,
    pub key: String,
    pub name: String,
    /// The name in every language it has (`LocalizedTextMap`), which `name` is one of.
    #[serde(default)]
    pub name_i18n: Value,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub description_i18n: Value,
    #[serde(default)]
    pub attributes: Value,
    #[serde(default)]
    pub relationships: Vec<Relationship>,
    pub status: String,
    pub updated_at: String,
}
/// The Catalog API's `DisplayTemplate`, which the detail is too.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct DisplayTemplate {
    pub display_template_id: String,
    pub key: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub target_kind: String,
    #[serde(default)]
    pub target_id: Option<String>,
    #[serde(default)]
    pub priority: f64,
    pub title_template: String,
    #[serde(default)]
    pub subtitle_template: Option<String>,
    /// The field keys the published title and subtitle need (`parseRequiredFieldKeys`: the
    /// strings of a list, or none).
    #[serde(default)]
    pub required_field_keys: Value,
    pub status: String,
    pub updated_at: String,
}

impl DisplayTemplate {
    pub fn required_field_keys(&self) -> Vec<&str> {
        self.required_field_keys.as_array().map(|keys| keys.iter().filter_map(Value::as_str).collect()).unwrap_or_default()
    }
}

/// The Catalog API's `CatalogItemListItem`, the fields the list shows.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct ItemRow {
    pub catalog_item_id: String,
    pub language_code: String,
    pub title: String,
    #[serde(default)]
    pub subtitle: Option<String>,
    #[serde(default)]
    pub blueprint: Option<BlueprintRef>,
    pub status: String,
    #[serde(default)]
    pub source_providers: Vec<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    pub updated_at: String,
}

/// `BlueprintRef`.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct BlueprintRef {
    pub blueprint_id: String,
    pub name: String,
}

/// The Catalog API's `CatalogItemDetail`, the fields the item's page shows,
/// and the title and subtitle in each locale, which a metadata revision sends back as they are.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct ItemDetail {
    pub catalog_item_id: String,
    pub language_code: String,
    #[serde(default)]
    pub title_i18n: Value,
    pub title: String,
    #[serde(default)]
    pub subtitle_i18n: Value,
    #[serde(default)]
    pub subtitle: Option<String>,
    #[serde(default)]
    pub display_identity_publication: Option<Readiness>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub blueprint: Option<BlueprintRef>,
    pub status: String,
    #[serde(default)]
    pub field_values: Vec<FieldValue>,
    #[serde(default)]
    pub categories: Vec<CategoryRef>,
    #[serde(default)]
    pub external_catalog_item_references: Vec<ExternalRef>,
    #[serde(default)]
    pub external_product_references: Vec<ExternalRef>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub image_urls: Vec<String>,
    #[serde(default)]
    pub image_fallback: Option<ImageFallback>,
    pub updated_at: String,
}

/// `DisplayIdentityPublicationReadiness`: whether the item's display identity lets it publish.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Readiness {
    pub status: String,
    #[serde(default)]
    pub reason_code: Option<String>,
    #[serde(default)]
    pub missing_tokens: Vec<String>,
    #[serde(default)]
    pub retryable: bool,
    #[serde(default)]
    pub precondition: Option<Precondition>,
}

/// What a draft still needs before its name matters (`CatalogItemPublicationPreconditionDto`).
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Precondition {
    pub code: String,
    #[serde(default)]
    pub missing_fields: Vec<MissingField>,
}

/// A required field the item has no value for.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct MissingField {
    pub field_id: String,
    pub name: String,
}

/// What a person does next so that a draft can be published, by the API's code.
#[derive(Clone, Copy, Debug)]
pub enum Need<'a> {
    Blueprint,
    ActiveBlueprint,
    Fields(&'a [MissingField]),
}

/// Why an item has no name to publish with yet, by the API's status (`CatalogItemPublicationReadiness`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Naming {
    Ready,
    /// No display template is for this item.
    NoTemplate,
    /// Its template needs values the item does not have (`Readiness::missing_values`).
    Missing,
    /// The item changed since its name was built.
    Outdated,
    /// The API could not say, or said something this page does not know.
    Unknown,
}

impl Readiness {
    /// What the API sends, and only this, for an item no template is for (`NO_TEMPLATE_MATCHED_TOKEN`).
    const NO_TEMPLATE: &str = "template";

    pub fn naming(&self) -> Naming {
        match self.status.as_str() {
            "current-resolved" => Naming::Ready,
            "degraded" if self.missing_tokens == [Self::NO_TEMPLATE] => Naming::NoTemplate,
            "degraded" if !self.missing_tokens.is_empty() => Naming::Missing,
            "outdated" => Naming::Outdated,
            _ => Naming::Unknown,
        }
    }

    /// The first thing the API says the draft needs. None for nothing, and for a code this page does
    /// not know, where publishing says what it is.
    pub fn need(&self) -> Option<Need<'_>> {
        let precondition = self.precondition.as_ref()?;
        match precondition.code.as_str() {
            "blueprint-missing" => Some(Need::Blueprint),
            "blueprint-inactive" => Some(Need::ActiveBlueprint),
            "fields-missing" => Some(Need::Fields(&precondition.missing_fields)),
            _ => None,
        }
    }

    /// Whether the API already says it would refuse to publish the item.
    pub fn refuses(&self) -> bool {
        self.need().is_some() || matches!(self.naming(), Naming::NoTemplate | Naming::Missing)
    }

    /// The values the template needs, without the words of its syntax: `field.card-number` is
    /// `card-number` and `reference.expansion.attributes.code` is `expansion code`.
    pub fn missing_values(&self) -> String {
        let plain = |token: &String| match token.split_once('.') {
            Some(("field" | "item", name)) => name.to_owned(),
            Some(("reference", path)) => {
                let words = path.split('.').filter(|word| !matches!(*word, "attributes" | "relationship"));
                words.collect::<Vec<_>>().join(" ")
            }
            _ => token.clone(),
        };
        self.missing_tokens.iter().map(plain).collect::<Vec<_>>().join(", ")
    }

    /// What the page says when the API has none (admin-web's fallback).
    pub fn unavailable() -> Self {
        Readiness {
            precondition: None,
            status: "unavailable".into(),
            reason_code: Some("display-identity-unavailable".into()),
            missing_tokens: Vec::new(),
            retryable: true,
        }
    }
}

/// A field's value on the item, and the reference record it names, if it is a reference.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct FieldValue {
    pub field_id: String,
    #[serde(default)]
    pub field_name: String,
    #[serde(default)]
    pub value: Value,
    #[serde(default)]
    pub reference: Option<Reference>,
}

/// `CatalogReferenceRecordRef`: a reference record and the records it relates to.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Reference {
    pub reference_id: String,
    pub type_key: String,
    pub key: String,
    pub name: String,
    #[serde(default)]
    pub attributes: Value,
    #[serde(default)]
    pub relationships: Vec<Relationship>,
    pub status: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Relationship {
    pub relationship_type: String,
    pub reference_id: String,
    #[serde(default)]
    pub reference: Option<Box<Reference>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct CategoryRef {
    pub category_id: String,
    pub name: String,
}

/// An external reference: a provider's key for the item (a catalog item reference), or for one
/// of its products, with the options that pick it (a product reference).
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct ExternalRef {
    pub provider_key: String,
    pub external_key: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub selected_options: Vec<SelectedOption>,
}

/// A dimension's option (`ProductContentSelectedOption`, and a product reference's options).
#[derive(Clone, Debug, Deserialize, Serialize, ToJson, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SelectedOption {
    pub dimension_id: String,
    pub option_id: String,
}

/// `CatalogItemImageFallback`.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct ImageFallback {
    pub url: String,
    pub alt: String,
    pub usage: String,
    #[serde(default)]
    pub variants: Value,
}

/// `ProductContentLineDetail`: a line of what a product contains, resolved to a catalog item or
/// left as the provider's evidence.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct ContentLine {
    pub line_id: String,
    pub container_catalog_item_id: String,
    #[serde(default)]
    pub container_selected_options: Option<Vec<SelectedOption>>,
    #[serde(default)]
    pub contained_catalog_item_id: Option<String>,
    #[serde(default)]
    pub contained_selected_options: Option<Vec<SelectedOption>>,
    #[serde(default)]
    pub quantity: Option<f64>,
    pub content_type_id: String,
    #[serde(default)]
    pub inclusion_policy_id: Option<String>,
    #[serde(default)]
    pub provenance: Value,
    pub resolution_status: String,
}

/// `ProductContentsAuthoringSnapshot`: a product's content lines and the version of their stream
/// they were read at, which a write of them sends back (`expectedVersion`).
#[derive(Clone, Debug, Deserialize)]
pub struct ContentsSnapshot {
    pub lines: Vec<ContentLine>,
    pub version: u64,
}

/// `ProductContentTypeRef` and `ProductContentInclusionPolicyRef`: a choice for a content line.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct ContentChoice {
    #[serde(alias = "content_type_id", alias = "inclusion_policy_id")]
    pub id: String,
    pub key: String,
    #[serde(default)]
    pub display_name: Value,
    pub status: String,
}

/// A reference record, as a field value's picker lists it (`ReferenceRecord`, the fields shown).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ReferenceRow {
    pub reference_record_id: String,
    pub type_key: String,
    pub key: String,
    pub name: String,
}

/// `BulkPublishCandidate`: an item a bulk publish takes, what it would do (`ready`, `blocked`)
/// or did (`published`, `failed`, `skipped`) and why; `retryable` when publishing it again
/// may succeed (its display identity was not resolved yet).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PublishCandidate {
    pub catalog_item_id: String,
    pub title: String,
    pub status: String,
    #[serde(default)]
    pub source_providers: Vec<String>,
    pub outcome: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub retryable: bool,
}

/// `BulkPublishPreview`. The confirm takes its `item_ids`, not the selection.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PublishPreview {
    #[serde(default)]
    pub item_ids: Vec<String>,
    pub total: u32,
    pub ready_count: u32,
    pub blocked_count: u32,
    #[serde(default)]
    pub candidates: Vec<PublishCandidate>,
}

impl PublishPreview {
    /// How many of the blocked items are published already, and how many are retired or archived. The API
    /// blocks them only because a publish takes drafts, so nobody has anything to fix on them.
    pub fn past_draft(&self) -> (u32, u32) {
        let count = |statuses: &[&str]| {
            let blocked = self.candidates.iter().filter(|c| c.outcome == "blocked");
            blocked.filter(|c| statuses.contains(&c.status.as_str())).count() as u32
        };
        (count(&["active"]), count(&["retired", "archived"]))
    }
}

/// `BulkPublishResult`.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PublishOutcome {
    pub total: u32,
    pub published_count: u32,
    pub failed_count: u32,
    pub skipped_count: u32,
    #[serde(default)]
    pub candidates: Vec<PublishCandidate>,
}

/// `BulkEditCatalogItemCandidate`.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct EditCandidate {
    pub catalog_item_id: String,
    pub title: String,
    pub status: String,
    #[serde(default)]
    pub blueprint_id: Option<String>,
    #[serde(default)]
    pub category_ids: Vec<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    pub outcome: String,
    #[serde(default)]
    pub reason: Option<String>,
}

/// `BulkEditCatalogItemPreview`.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct EditPreview {
    pub action: String,
    pub total: u32,
    pub ready_count: u32,
    pub blocked_count: u32,
    #[serde(default)]
    pub candidates: Vec<EditCandidate>,
}

/// `BulkEditCatalogItemResult`.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct EditOutcome {
    pub action: String,
    pub total: u32,
    pub succeeded_count: u32,
    pub skipped_count: u32,
    pub failed_count: u32,
    #[serde(default)]
    pub candidates: Vec<EditCandidate>,
}

/// One record of a bulk change: what it is, its status, and what the change does to it
/// (`BulkLifecycleCandidate`: `ready` or `blocked` in a preview; `succeeded`, `skipped` or
/// `failed` in a result) and why.
/// A draft removal's (`BulkRemoveDraftCandidate`) names its record by `catalog_item_id` and `title`.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Candidate {
    #[serde(alias = "catalog_item_id")]
    pub id: String,
    #[serde(alias = "title")]
    pub label: String,
    pub status: String,
    pub outcome: String,
    #[serde(default)]
    pub reason: Option<String>,
}

/// What a bulk change would do (`BulkLifecyclePreview`). The API decides which records are ready.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Preview {
    pub action: String,
    #[serde(default)]
    pub ids: Vec<String>,
    pub total: u32,
    pub ready_count: u32,
    pub blocked_count: u32,
    #[serde(default)]
    pub candidates: Vec<Candidate>,
}

/// What a bulk change did (`BulkLifecycleResult`, or a draft removal's `BulkRemoveDraftResult`,
/// which has no action).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Outcome {
    #[serde(default)]
    pub action: String,
    pub total: u32,
    pub succeeded_count: u32,
    pub skipped_count: u32,
    pub failed_count: u32,
    #[serde(default)]
    pub candidates: Vec<Candidate>,
}

/// What removing drafts would do (`BulkRemoveDraftPreview`): each item is `ready` or `blocked`
/// (not a draft, or not found), as the API decides. The confirm takes the same selection.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RemovalPreview {
    #[serde(default)]
    pub item_ids: Vec<String>,
    pub total: u32,
    pub ready_count: u32,
    pub blocked_count: u32,
    #[serde(default)]
    pub candidates: Vec<Candidate>,
}

/// A bulk change's job (`CatalogAuthoringBulkJob<T>`): queued, running, then completed with its
/// outcome or failed with a message. The outcome's shape is the kind's: a lifecycle change's or a
/// draft removal's [`Outcome`], a catalog item publish's [`PublishOutcome`], an item edit's
/// [`EditOutcome`].
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[serde(bound(deserialize = "R: Deserialize<'de>", serialize = "R: Serialize"))]
pub struct Job<R = Outcome> {
    pub job_id: String,
    pub kind: String,
    pub action: String,
    pub status: String,
    pub progress: Progress,
    #[serde(default = "none")]
    pub result: Option<R>,
    #[serde(default)]
    pub error_message: Option<String>,
}

fn none<R>() -> Option<R> {
    None
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub completed: u32,
    pub total: u32,
    #[serde(default)]
    pub current_name: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
}

/// The job kinds of a catalog item bulk change.
pub const ITEMS_PUBLISH: &str = "catalog.authoring.items.publish";
pub const ITEMS_EDIT: &str = "catalog.authoring.items.edit";
pub const ITEMS_REMOVE_DRAFTS: &str = "catalog.authoring.items.remove-drafts";

impl<R> Job<R> {
    /// Done: completed or failed. Its stream sends nothing after.
    pub fn done(&self) -> bool {
        matches!(self.status.as_str(), "completed" | "failed")
    }

    /// The kind of record the job changes, when it is one the area edits.
    pub fn of(&self) -> Option<Kind> {
        match self.kind.as_str() {
            "catalog.authoring.dimensions.lifecycle" => Some(Kind::Dimensions),
            "catalog.authoring.fields.lifecycle" => Some(Kind::Fields),
            "catalog.authoring.categories.lifecycle" => Some(Kind::Categories),
            "catalog.authoring.components.lifecycle" => Some(Kind::Components),
            "catalog.authoring.blueprints.lifecycle" => Some(Kind::Blueprints),
            "catalog.authoring.reference-types.lifecycle" => Some(Kind::ReferenceTypes),
            "catalog.authoring.reference-records.lifecycle" => Some(Kind::ReferenceRecords),
            "catalog.authoring.items.lifecycle" | ITEMS_PUBLISH | ITEMS_EDIT | ITEMS_REMOVE_DRAFTS => Some(Kind::Items),
            _ => None,
        }
    }
}

impl Job<Value> {
    /// The job with its outcome read as `S` (none when it is not one).
    pub fn read<S: DeserializeOwned>(&self) -> Job<S> {
        Job {
            job_id: self.job_id.clone(),
            kind: self.kind.clone(),
            action: self.action.clone(),
            status: self.status.clone(),
            progress: self.progress.clone(),
            result: self.result.clone().and_then(|result| serde_json::from_value(result).ok()),
            error_message: self.error_message.clone(),
        }
    }
}

/// A job's status stream (`/bulk-authoring-jobs/{id}/events`), for `Caller::watch_job`.
pub fn job_events(id: &str) -> String {
    format!("{API}/bulk-authoring-jobs/{}/events", segment(id))
}

/// The context the catalog's reads name (`chase-sets-read-target-context`).
pub const CONTEXT: &str = CATALOG;

/// A write the API accepted: the receipt the next read waits for.
pub struct Written {
    pub receipt: Option<Receipt>,
}

/// The kinds the catalog area edits, by their API path.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Dimensions,
    Fields,
    Categories,
    Components,
    Blueprints,
    DisplayTemplates,
    ReferenceTypes,
    Items,
    ProductContents,
    ReferenceRecords,
    ScopeRecords,
    AttentionQueue,
    AliasReview,
    ProviderScopeMappings,
    SourceObservations,
    ProviderScopeDiscovery,
}

impl Kind {
    fn path(self) -> &'static str {
        match self {
            Kind::Dimensions => "dimensions",
            Kind::Fields => "fields",
            Kind::Categories => "categories",
            Kind::Components => "components",
            Kind::Blueprints => "blueprints",
            Kind::DisplayTemplates => "display-templates",
            Kind::ReferenceTypes => "reference-types",
            Kind::Items => "items",
            Kind::ProductContents => "product-contents",
            Kind::ReferenceRecords => "reference-records",
            Kind::ScopeRecords => "scope-records",
            Kind::AttentionQueue => "attention-queue",
            Kind::AliasReview => "alias-review",
            Kind::ProviderScopeMappings => "provider-scope-mappings",
            Kind::SourceObservations => "source-observations",
            Kind::ProviderScopeDiscovery => "provider-scope-discovery",
        }
    }
}

/// Why an item was not published, and the first of the required fields it has no value for.
pub struct NotPublished {
    pub error: ApiError,
    pub missing_field: Option<String>,
}

impl From<reqwest::Error> for NotPublished {
    fn from(error: reqwest::Error) -> Self {
        NotPublished { error: error.into(), missing_field: None }
    }
}

/// The catalog calls. A trait because the caller is the shared crate's.
pub trait Catalog {
    /// A page of `kind`, with the list's query (`search=..&status=..&limit=50&offset=0`).
    async fn list<T: DeserializeOwned>(&self, kind: Kind, query: &str) -> Result<List<T>, ApiError>;
    async fn get<T: DeserializeOwned>(&self, kind: Kind, id: &str) -> Result<T, ApiError>;
    /// A command: `POST` or `PUT` to `/api/catalog/{kind}{rest}` with `body` (`rest` starts with
    /// `/`, or is empty for a create).
    async fn command(&self, method: Method, kind: Kind, rest: &str, body: Option<&Value>) -> Result<Written, ApiError>;
    /// A command checked against the revision its form was drawn from, sent as `If-Match`: the API
    /// refuses it when that revision has been replaced.
    async fn command_at(&self, method: Method, kind: Kind, rest: &str, body: &Value, revision: &str)
    -> Result<Written, ApiError>;
    /// Publishes a catalog item.
    async fn publish_item(&self, id: &str, body: &Value) -> Result<Written, NotPublished>;
    /// What a bulk change of `kind` would do: `body` is `{ action, selection }`.
    async fn bulk_preview(&self, kind: Kind, body: &Value) -> Result<Preview, ApiError>;
    /// Starts a bulk change of `kind`: its job (202), which runs it.
    async fn bulk_confirm(&self, kind: Kind, body: &Value) -> Result<Job, ApiError>;
    /// A `POST` to `/api/catalog/{kind}{rest}` that answers with `T`: a catalog item bulk
    /// change's preview, or its job.
    async fn post<T: DeserializeOwned>(&self, kind: Kind, rest: &str, body: &Value) -> Result<T, ApiError>;
    /// A `POST` like `post` that creates what it answers with (a provider profile's draft): the
    /// answer, and the receipt the next read waits for.
    async fn post_written<T: DeserializeOwned>(&self, kind: Kind, rest: &str, body: &Value) -> Result<(T, Written), ApiError>;
    async fn job<R: DeserializeOwned>(&self, id: &str) -> Result<Job<R>, ApiError>;
    /// A read of `/api/catalog/{kind}{rest}`, `rest` encoded by the caller (`under`).
    async fn read_at<T: DeserializeOwned>(&self, kind: Kind, rest: &str) -> Result<T, ApiError>;
}

impl Catalog for Caller<'_> {
    async fn list<T: DeserializeOwned>(&self, kind: Kind, query: &str) -> Result<List<T>, ApiError> {
        self.read(&format!("{API}/{}?{query}", kind.path()), CATALOG).await
    }

    async fn get<T: DeserializeOwned>(&self, kind: Kind, id: &str) -> Result<T, ApiError> {
        self.read(&format!("{API}/{}/{}", kind.path(), segment(id)), CATALOG).await
    }

    async fn command(&self, method: Method, kind: Kind, rest: &str, body: Option<&Value>) -> Result<Written, ApiError> {
        let mut req = self.request(method, &format!("{API}/{}{rest}", kind.path()), CATALOG);
        if let Some(body) = body {
            req = req.json(body);
        }
        let (_, receipt): (Value, _) = self.write(req).await?;
        Ok(Written { receipt })
    }

    async fn command_at(
        &self,
        method: Method,
        kind: Kind,
        rest: &str,
        body: &Value,
        revision: &str,
    ) -> Result<Written, ApiError> {
        let req = self
            .request(method, &format!("{API}/{}{rest}", kind.path()), CATALOG)
            .header(header::IF_MATCH, format!("\"{revision}\""))
            .json(body);
        let (_, receipt): (Value, _) = self.write(req).await?;
        Ok(Written { receipt })
    }

    async fn publish_item(&self, id: &str, body: &Value) -> Result<Written, NotPublished> {
        let path = format!("{API}/{}{}", Kind::Items.path(), under(id, &["publish"]));
        let res = self.request(Method::POST, &path, CATALOG).json(body).send().await?;
        let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
        if status.is_success() {
            return Ok(Written { receipt: Receipt::from_response(res.headers()) });
        }
        let body: Value = res.json().await.unwrap_or_default();
        let text = |value: &Value| value.as_str().map(str::to_owned);
        let error = &body["error"];
        Err(NotPublished {
            error: ApiError::Status { status, code: text(&error["code"]), message: text(&error["message"]).unwrap_or_default() },
            missing_field: text(&error["missingFieldIds"][0]),
        })
    }

    async fn bulk_preview(&self, kind: Kind, body: &Value) -> Result<Preview, ApiError> {
        let req = self.request(Method::POST, &format!("{API}/{}/bulk-lifecycle/preview", kind.path()), CATALOG);
        let (preview, _) = self.write(req.json(body)).await?;
        Ok(preview)
    }

    async fn bulk_confirm(&self, kind: Kind, body: &Value) -> Result<Job, ApiError> {
        let req = self.request(Method::POST, &format!("{API}/{}/bulk-lifecycle/confirm", kind.path()), CATALOG);
        let (job, _) = self.write(req.json(body)).await?;
        Ok(job)
    }

    async fn post<T: DeserializeOwned>(&self, kind: Kind, rest: &str, body: &Value) -> Result<T, ApiError> {
        let req = self.request(Method::POST, &format!("{API}/{}{rest}", kind.path()), CATALOG);
        let (answer, _) = self.write(req.json(body)).await?;
        Ok(answer)
    }

    async fn post_written<T: DeserializeOwned>(&self, kind: Kind, rest: &str, body: &Value) -> Result<(T, Written), ApiError> {
        let req = self.request(Method::POST, &format!("{API}/{}{rest}", kind.path()), CATALOG);
        let (answer, receipt) = self.write(req.json(body)).await?;
        Ok((answer, Written { receipt }))
    }

    async fn job<R: DeserializeOwned>(&self, id: &str) -> Result<Job<R>, ApiError> {
        self.read(&format!("{API}/bulk-authoring-jobs/{}", segment(id)), CATALOG).await
    }

    async fn read_at<T: DeserializeOwned>(&self, kind: Kind, rest: &str) -> Result<T, ApiError> {
        self.read(&format!("{API}/{}{rest}", kind.path()), CATALOG).await
    }
}

/// `/{id}` and more segments, each encoded.
pub fn under(id: &str, rest: &[&str]) -> String {
    std::iter::once(id).chain(rest.iter().copied()).map(|s| format!("/{}", segment(s))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The page's script reads a dimension's fields beside its options, as the API sends them.
    #[test]
    fn a_dimension_detail_is_written_as_serde_writes_it() {
        let detail = DimensionDetail {
            dimension: Dimension {
                dimension_id: "dim_1".into(),
                key: "grade".into(),
                name: "Grade".into(),
                description: None,
                value_kind: "numeric".into(),
                option_matching: "or-better".into(),
                status: "active".into(),
                updated_at: "2026-10-25T00:00:00Z".into(),
            },
            options: vec![DimensionOption {
                option_id: "chc_1".into(),
                code: "nm".into(),
                label: "Near Mint".into(),
                label_i18n: Some(LocalizedText {
                    default_locale: "en".into(),
                    values: BTreeMap::from([("en".into(), "Near Mint".into())]),
                }),
                display_order: 1,
                numeric_value: Some(9.5),
                status: "active".into(),
                applies_when: vec![AppliesIds { dimension_id: "dim_2".into(), option_ids: vec!["chc_9".into()] }],
            }],
        };
        let derived: serde_json::Value = serde_json::from_str(&detail.to_json()).unwrap();
        assert_eq!(derived, serde_json::to_value(&detail).unwrap());
    }
}

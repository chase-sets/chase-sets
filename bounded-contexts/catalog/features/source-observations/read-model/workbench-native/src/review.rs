//! What a page says of the observations its selection covers, and what a promotion of them would do
//! (`primary-workbench-source-observation-review.ts`), counted from the stored scopes and, on a daily
//! page, from the observations it lists.

use chase_sets_projection_runner::js;
use serde_json::{Value, json};

use crate::{
    context::{Context, DAILY},
    observations::{Page, REVIEW, Seen},
    scope::{Row, Scope},
    support::{Names, is, is_stop_blocker, list, text},
    truthy,
};

/// `defaultReviewPageSize`
pub(crate) const LISTED: i64 = 25;

/// The observations of the selected scopes, by what became of them.
#[derive(Debug)]
pub(crate) struct Review {
    /// As the scopes count them.
    observed: i64,
    pub changed: i64,
    promoted: i64,
    rejected: i64,
    pub has_scopes: bool,
    page: Page,
}

/// What a promotion preview reads beside the review.
pub(crate) struct Acting<'a> {
    pub blockers: &'a Names,
    pub active_version: Option<&'a str>,
    pub active_jobs: usize,
    pub failed_jobs: usize,
    pub can_manage: bool,
    pub previewed: Previewed<'a>,
}

/// What promoting the selection would do now, null where that was not asked or could not be read.
#[derive(Clone, Copy)]
pub(crate) struct Previewed<'a> {
    pub preview: &'a Value,
    /// Whether it covers all that is selected.
    pub is_whole: bool,
}

impl Previewed<'_> {
    pub const NONE: Self = Self {
        preview: &Value::Null,
        is_whole: false,
    };
}

impl Review {
    pub fn of(rows: &[&Row], page: Page) -> Self {
        let sum = |count: fn(&Row) -> i64| rows.iter().map(|row| count(row)).sum();
        Self {
            observed: sum(|row| row.observed_observations),
            changed: sum(|row| row.changed_observations),
            promoted: sum(|row| row.promoted_observations),
            rejected: sum(|row| row.rejected_observations),
            has_scopes: !rows.is_empty(),
            page,
        }
    }

    /// Whether no scope counts what the page nevertheless lists.
    fn is_uncounted(&self) -> bool {
        !self.has_scopes && self.page.is_read && self.page.ready() > 0
    }

    fn eligible(&self) -> i64 {
        if self.is_uncounted() {
            self.page.total
        } else {
            (self.observed + self.changed).max(0)
        }
    }

    pub fn observed(&self) -> i64 {
        if self.observed == 0 && self.is_uncounted() {
            self.page.total
        } else {
            self.observed
        }
    }

    fn freshness(&self) -> &'static str {
        if self.page.is_unread {
            "unavailable"
        } else if self.has_scopes {
            "fresh"
        } else {
            "partial"
        }
    }

    /// `promotionReadyCountFor`: of observations that were picked by hand, those a page lists.
    pub fn ready(&self, context: &Context) -> i64 {
        if self.page.is_unread && !self.counts_alone(context) {
            0
        } else if !context.selected_observation_ids.is_empty()
            || self.page.is_read && is_narrowed(context)
        {
            self.page.ready()
        } else {
            self.eligible()
        }
    }

    fn duplicates(&self) -> usize {
        self.page
            .rows
            .iter()
            .filter(|row| row.duplicates > 0)
            .count()
    }

    /// `sourceObservationReviewCompositionFor`
    pub fn told(&self, context: &Context, blockers: &Names) -> Value {
        let Page {
            limit,
            offset,
            total,
            ..
        } = self.page;
        let cursor = |offset: i64| format!("offset:{offset}");
        let link = |offset: i64| {
            let there = Context {
                review_offset: u64::try_from(offset).ok().filter(|offset| *offset > 0),
                ..context.clone()
            };
            there.href(REVIEW)
        };
        let before = (offset > 0).then(|| (offset - limit).max(0));
        let after = (offset + limit < total).then_some(offset + limit);
        let rows = self.page.rows.iter().map(|row| row.told.clone());
        json!({
            "freshness": self.freshness(),
            "counts": {
                "observed": self.observed(),
                "changed": self.changed,
                "promoted": self.promoted,
                "rejected": self.rejected,
                "blocked": blockers.len(),
                "eligible": self.eligible(),
            },
            "cursor": (offset > 0).then(|| cursor(offset)),
            "selectedObservationIds": context.selected_observation_ids,
            "evidenceSummariesRedacted": true,
            "duplicateConflictCount": self.duplicates(),
            "promotionReadyCount": self.ready(context),
            "filters": filters(context),
            "statusFilters": self.status_filters(context),
            "pagination": {
                "mode": "offset",
                "limit": limit,
                "offset": offset,
                "total": total,
                "nextCursor": after.map(cursor),
                "previousCursor": before.map(cursor),
                "previousHref": before.map(link),
                "nextHref": after.map(link),
            },
            "rows": rows.collect::<Vec<_>>(),
        })
    }

    /// `reviewStatusFiltersFor`
    fn status_filters(&self, context: &Context) -> Vec<Value> {
        let observed = self.observed();
        let all = observed + self.changed + self.promoted + self.rejected;
        let options = [
            ("all", all),
            ("observed", observed),
            ("eligible", self.eligible()),
            ("promoted", self.promoted),
            ("rejected", self.rejected),
        ];
        let link = |status: &str| {
            let mut filters = context.source_observation_filters.clone();
            filters.retain(|(name, _)| name != "status");
            if status != "all" {
                filters.push(("status".to_owned(), status.to_owned()));
            }
            let context = Context {
                review_offset: None,
                source_observation_filters: filters,
                ..context.clone()
            };
            context.href(DAILY)
        };
        options
            .iter()
            .map(|(status, count)| json!({ "value": status, "count": count, "href": link(status) }))
            .collect()
    }

    /// `promotionPreviewFor`
    pub fn promotion(&self, context: &Context, acting: &Acting<'_>) -> Value {
        let selected = &context.selected_observation_ids;
        let is_picked = !selected.is_empty();
        let rows = self.page.rows.iter();
        let rows: Vec<&Seen> = rows
            .filter(|row| !is_picked || selected.contains(&row.id))
            .collect();
        let whole = |count: usize| i64::try_from(count).unwrap_or(i64::MAX);
        let count = |is_so: fn(&Seen) -> bool| whole(rows.iter().filter(|row| is_so(row)).count());
        let eligible = if is_picked {
            count(|row| row.state == "eligible")
        } else {
            self.ready(context)
        };
        let requested = if is_picked {
            whole(selected.len())
        } else {
            self.page.total.max(eligible)
        };
        let (blocked, skipped, conflicting) = if rows.is_empty() {
            let blocked = whole(acting.blockers.len());
            let skipped = if is_picked {
                (requested - eligible - blocked).max(0)
            } else {
                self.rejected
            };
            (blocked, skipped, whole(self.duplicates()))
        } else {
            (
                count(|row| row.state == "blocked"),
                count(|row| matches!(row.state, "already-promoted" | "rejected")),
                count(|row| row.duplicates > 0 || row.has_conflict),
            )
        };
        let (kind, label) = if is_picked {
            ("explicit-rows", "Explicit selected observations")
        } else {
            ("matching-filter", "Matching filtered observations")
        };
        let stale = self.stale_reasons(context, acting, eligible);
        let is_stale = !stale.is_empty();
        let mut overlapping = Vec::new();
        if acting.active_jobs > 0 {
            overlapping.push("active-job-conflict");
        }
        if acting.active_jobs > 1 {
            overlapping.push("concurrent-job");
        }
        let mut blockers = Names::default();
        if eligible <= 0 {
            blockers.add("no-promotion-eligible-observations");
        }
        if !acting.can_manage {
            blockers.add("permission-denied");
        }
        let kept = acting.blockers.iter().filter(|name| stops_promotion(name));
        kept.for_each(|name| blockers.add(name));
        overlapping.iter().for_each(|name| blockers.add(name));
        if rows
            .iter()
            .any(|row| row.blocker == Some("promotion-conflict"))
        {
            blockers.add("promotion-conflict");
        }
        let validation = validation(context, &acting.previewed.preview["validation"]);
        let mut unresolved = list(&validation, "identityDiagnostics").iter();
        if unresolved.any(|diagnostic| is(diagnostic, "blocking")) {
            blockers.add("display-identity-unresolvable");
        }
        if is_stale {
            blockers.add("stale-promotion-preview");
        }
        let preview_id = truthy(&context.promotion_preview_id);
        let plan = preview_id.map(|id| {
            let version = context.profile_version.as_deref().unwrap_or("none");
            format!(
                "preview:{id}:{kind}:requested:{requested}:eligible:{eligible}:profile:{version}"
            )
        });
        json!({
            "previewId": context.promotion_preview_id,
            "previewCommittable": acting.previewed.is_whole && preview_id.is_some() && !is_stale,
            "receipt": null,
            "currentFingerprint": acting.previewed.preview["fingerprint"],
            "validation": validation,
            "freshness": if is_stale { "stale" } else if eligible > 0 { "fresh" } else { "partial" },
            "scope": {
                "kind": kind,
                "label": label,
                "requestedCount": requested,
                "eligibleCount": eligible,
                "selectedObservationIds": selected,
                "filterSummary": filter_summary(context),
                "partialFailureMode": "per-observation",
            },
            "outcomeCounts": {
                "eligible": eligible,
                "blocked": blocked,
                "skipped": skipped,
                "conflicting": conflicting,
                "failed": acting.failed_jobs,
            },
            "commandPlanHash": plan,
            "confirmationRequired": eligible > 0,
            "destructiveCount": 0,
            "executionSafeguards": {
                "previewRequired": true,
                "previewFresh": preview_id.is_some() && !is_stale,
                "stalePreviewRejected": is_stale,
                "idempotencyRequired": true,
                "doubleSubmitProtection": true,
                "rejectsWhenChanged": [
                    "observations",
                    "profile-version",
                    "rollout-state",
                    "permissions",
                    "command-inputs",
                ],
                "staleReasons": stale,
                "overlappingActionBlockers": overlapping,
            },
            "blockers": blockers.told(),
        })
    }

    /// `promotionPreviewStaleReasonsFor`
    fn stale_reasons(
        &self,
        context: &Context,
        acting: &Acting<'_>,
        eligible: i64,
    ) -> Vec<&'static str> {
        if truthy(&context.promotion_preview_id).is_none() {
            return Vec::new();
        }
        let asked = truthy(&context.profile_version);
        let active = acting.active_version.filter(|version| !version.is_empty());
        let is_other_version =
            asked.is_some_and(|asked| active.is_some_and(|active| active != asked));
        let is_denied = !acting.can_manage || acting.blockers.has("permission-denied");
        let reasons = [
            (
                "observations",
                self.freshness() != "fresh" && !self.counts_alone(context),
            ),
            ("profile-version", is_other_version),
            ("rollout-state", acting.blockers.iter().any(is_stop_blocker)),
            ("permissions", is_denied),
            ("command-inputs", eligible <= 0),
        ];
        let reasons = reasons.into_iter().filter(|(_, is_so)| *is_so);
        reasons.map(|(reason, _)| reason).collect()
    }

    /// `canUseAggregatePromotionReadiness`
    fn counts_alone(&self, context: &Context) -> bool {
        self.eligible() > 0
            && truthy(&context.import_scope).is_some()
            && context.selected_observation_ids.is_empty()
            && !is_narrowed(context)
    }
}

/// `hasNarrowingReviewFilters`
fn is_narrowed(context: &Context) -> bool {
    let mut filters = context.source_observation_filters.iter();
    filters.any(|(name, value)| {
        !value.is_empty() && !matches!(name.as_str(), "providerKey" | "importScope")
    })
}

/// `promotionValidationFor`: what keeps an observation from being promoted, without its title or what
/// a provider wrote.
fn validation(context: &Context, validation: &Value) -> Value {
    const UNRESOLVED: &str = "display-identity-unresolvable";
    if truthy(&context.promotion_preview_id).is_none() || validation.is_null() {
        return json!({
            "promoteAsDraft": context.promote_as_draft,
            "coverage": "not-previewed",
            "coveredCount": 0,
            "continuation": null,
            "identityDiagnostics": [],
            "otherBlockedObservationIds": [],
        });
    }
    let diagnostics = list(validation, "diagnostics");
    let is_unresolved = |of: &&Value| text(of, "code") == Some(UNRESOLVED);
    let unresolved = diagnostics.iter().filter(is_unresolved);
    let unresolved = unresolved.filter(|of| of["displayIdentity"].is_object());
    let unresolved = unresolved.map(|of| {
        let identity = &of["displayIdentity"];
        json!({
            "observationId": of["observationId"],
            "blocking": of["blocking"],
            "templateReason": identity["templateReason"],
            "diagnosticText": of["diagnosticText"],
            "missingTokens": identity["missingTokens"],
            "templateKey": identity["templateKey"],
        })
    });
    let others = diagnostics
        .iter()
        .filter(|of| is(of, "blocking") && !is_unresolved(of));
    let others: Names = others.filter_map(|of| text(of, "observationId")).collect();
    let mut others = others.told();
    js::sort(&mut others);
    json!({
        "promoteAsDraft": validation["promoteAsDraft"],
        "coverage": validation["coverage"],
        "coveredCount": list(validation, "coveredObservationIds").len(),
        "continuation": validation["continuation"],
        "identityDiagnostics": unresolved.collect::<Vec<_>>(),
        "otherBlockedObservationIds": others,
    })
}

/// `isPromotionExecutionReadinessBlocker`
fn stops_promotion(blocker: &str) -> bool {
    matches!(
        blocker,
        "authorization-denied"
            | "deploy-skew-unsupported-version"
            | "kill-switch-active"
            | "missing-active-profile"
            | "permission-denied"
            | "profile-version-missing"
            | "read-model-unavailable"
            | "rollout-disabled"
            | "security-privacy-blocked"
            | "source-projection-stale"
    )
}

/// `reviewFiltersFor`
fn filters(context: &Context) -> Vec<Value> {
    let scope = Scope::of_context(context).observations(context);
    let own = |text: &Option<String>| json!(text);
    let has = |text: &Option<String>| truthy(text).is_some();
    let given = |name: &str| json!(context.filter(name));
    let filters = [
        (
            "providerKey",
            "Provider",
            own(&context.provider_key),
            has(&context.provider_key),
        ),
        (
            "unitKey",
            "Unit",
            own(&context.unit_key),
            has(&context.unit_key),
        ),
        (
            "profileVersion",
            "Profile",
            own(&context.profile_version),
            has(&context.profile_version),
        ),
        ("status", "Status", scope["status"].clone(), true),
        ("language", "Language", scope["language"].clone(), true),
        ("setId", "Set", scope["expansionId"].clone(), true),
        (
            "observedAfter",
            "Observed after",
            given("observedAfter"),
            false,
        ),
        (
            "observedBefore",
            "Observed before",
            given("observedBefore"),
            false,
        ),
    ];
    let told = filters.into_iter().map(|(key, label, value, applied)| {
        json!({ "key": key, "label": label, "value": value, "serverApplied": applied })
    });
    told.collect()
}

/// `promotionFilterSummaryFor`
fn filter_summary(context: &Context) -> Vec<String> {
    let filters = filters(context);
    let said = filters.iter().filter_map(|filter| {
        let value = filter["value"].as_str().filter(|value| !value.is_empty())?;
        Some(format!("{}: {value}", filter["label"].as_str()?))
    });
    let said: Vec<String> = said.collect();
    if said.is_empty() {
        vec!["No review filters".to_owned()]
    } else {
        said
    }
}

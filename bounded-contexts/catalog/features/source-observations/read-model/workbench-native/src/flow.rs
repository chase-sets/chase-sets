//! The stages of the daily flow and what is wrong with the page as a whole
//! (`primary-workbench-daily-flow.ts`).

use serde_json::{Value, json};

use crate::support::{Names, is, is_stop_blocker, list, text, texts, whole};

const STAGES: [&str; 3] = ["run-sync", "review-changes", "create-items"];
const DENIALS: [&str; 3] = ["permission-denied", "authorization-denied", "rbac-missing"];

/// The parts of a daily page that the flow is decided on, as they are told.
pub(crate) struct Parts<'a> {
    pub section: &'a str,
    pub readiness: &'a Value,
    pub sync_blockers: &'a Names,
    pub import_jobs: &'a Value,
    pub review: &'a Value,
    pub promotion: &'a Value,
    pub result: &'a Value,
    pub actions: &'a [Value],
}

impl Parts<'_> {
    /// `catalogPrimaryWorkbenchDailyFlowFor`
    pub fn flow(&self) -> Value {
        let open = self.named_stage().unwrap_or_else(|| self.stage_of_work());
        let changed = whole(&self.review["counts"], "changed");
        let is_synced = !list(self.import_jobs, "jobs").is_empty() || changed > 0;
        let is_created = !self.result.is_null();
        let is_reviewed =
            whole(self.review, "promotionReadyCount") == 0 && (is_created || is_synced);
        // A stop blocks the sync only where it leaves no unit to start.
        let is_sync_blocked = texts(self.readiness, "blockers")
            .iter()
            .any(|blocker| !is_stop_blocker(blocker))
            || self.sync_blockers.iter().any(is_stop_blocker);
        let is_create_blocked = !list(self.promotion, "blockers").is_empty();
        let stages = [
            (is_sync_blocked, is_synced),
            (false, is_reviewed),
            (is_create_blocked, is_created),
        ];
        let open_at = STAGES.iter().position(|stage| *stage == open);
        let stages = STAGES.iter().zip(stages).enumerate();
        let stages = stages.map(|(at, (key, (is_blocked, is_done)))| {
            let state = if is_blocked {
                "blocked"
            } else if Some(at) == open_at {
                "current"
            } else if Some(at) < open_at || is_done {
                "complete"
            } else {
                "upcoming"
            };
            json!({ "key": key, "state": state })
        });
        json!({ "openStage": open, "stages": stages.collect::<Vec<_>>() })
    }

    /// `routeSectionStage`
    fn named_stage(&self) -> Option<&'static str> {
        Some(match self.section {
            "import-jobs" | "provider-scope-selection" | "readiness" => "run-sync",
            "source-observation-review" | "conflict-resolution" => "review-changes",
            "promotion-preview" | "promotion-result" => "create-items",
            _ => return None,
        })
    }

    /// `workStage`
    fn stage_of_work(&self) -> &'static str {
        let preview = text(self.promotion, "previewId").unwrap_or_default();
        if !self.result.is_null() || !preview.is_empty() {
            "create-items"
        } else if !list(self.review, "rows").is_empty()
            || whole(self.review, "promotionReadyCount") > 0
            || whole(&self.review["counts"], "changed") > 0
        {
            "review-changes"
        } else {
            "run-sync"
        }
    }

    /// `catalogPrimaryWorkbenchDailyStatusFor`
    pub fn status(&self) -> Value {
        json!({ "governance": self.governance(), "health": self.health() })
    }

    fn governance(&self) -> Option<&'static str> {
        let blockers = [self.readiness, self.promotion].map(|part| texts(part, "blockers"));
        let has = |is_so: fn(&str) -> bool| blockers.iter().flatten().any(|name| is_so(name));
        let mut actions = self.actions.iter();
        if !is(self.readiness, "rbacAllowed")
            || actions.any(|action| text(action, "state") == Some("denied"))
            || has(|name| DENIALS.contains(&name))
        {
            Some("denied")
        } else if !is(self.readiness, "rolloutEnabled") || has(is_stop_blocker) {
            Some("stopped")
        } else {
            None
        }
    }

    fn health(&self) -> Option<&'static str> {
        let transport = texts(self.readiness, "providerTransport");
        let stops = |kind: &&str| {
            matches!(
                *kind,
                "timeout" | "pagination-failure" | "degraded-provider"
            )
        };
        if transport.iter().any(|kind| stops(kind)) {
            Some("blocked")
        } else if !transport.is_empty()
            || text(self.readiness, "freshness") != Some("fresh")
            || whole(self.import_jobs, "failedJobCount") > 0
        {
            Some("degraded")
        } else {
            None
        }
    }
}

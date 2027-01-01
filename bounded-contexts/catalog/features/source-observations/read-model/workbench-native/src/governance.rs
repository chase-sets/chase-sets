//! What an operator may do and what is stopped (`primary-workbench-governance-controls.ts`), with
//! the states of the commands (`primary-workbench-surface-actions.ts`).

use serde_json::{Value, json};

use crate::{
    context::Context,
    jobs,
    page::Core,
    support::{self, Names, add_jobs, list, text, texts},
    truthy,
};

const DASHBOARD: &str = "https://grafana.chasesets.com/d/chase-sets-catalog-control-plane/catalog-integration-control-plane";
const RUNBOOK: &str = "https://github.com/chase-sets/chase-sets/blob/main/docs/runbooks/catalog-integration-operations.md";

/// `catalogPrimaryWorkbenchActions`, as far as the matrix tells them: the command, its route below
/// the Catalog's, and whether it is confirmed first. All of them need `catalog.manage`.
const COMMANDS: [(&str, &str, bool); 25] = [
    (
        "scope.sync",
        "source-observations/catalog-sync-scope/runs",
        false,
    ),
    (
        "scope.import",
        "source-observations/admin/import-jobs",
        false,
    ),
    (
        "job.resume",
        "source-observations/admin/import-jobs/:jobId/resume",
        false,
    ),
    (
        "job.retry",
        "source-observations/admin/import-jobs/:jobId/retry",
        false,
    ),
    (
        "job.cancel",
        "source-observations/admin/import-jobs/:jobId/cancel",
        false,
    ),
    (
        "provider-profile.clone",
        "source-observations/admin/provider-profiles/:providerKey/:profileVersion/clone",
        false,
    ),
    (
        "provider-profile.activate",
        "source-observations/admin/provider-profiles/:providerKey/:profileVersion/activate",
        true,
    ),
    (
        "provider-profile.rollback",
        "source-observations/admin/provider-profiles/:providerKey/:profileVersion/rollback",
        true,
    ),
    (
        "provider-profile.deprecate",
        "source-observations/admin/provider-profiles/:providerKey/:profileVersion/deprecate",
        true,
    ),
    (
        "provider-profile.retire",
        "source-observations/admin/provider-profiles/:providerKey/:profileVersion/retire",
        true,
    ),
    (
        "provider-profile.edit-section",
        "source-observations/admin/provider-profiles/:providerKey/:profileVersion/sections/:section",
        false,
    ),
    (
        "observation.promote",
        "source-observations/admin/promotions",
        true,
    ),
    (
        "observation.reject",
        "source-observations/admin/rejections",
        true,
    ),
    (
        "observation.defer",
        "source-observations/admin/deferrals",
        false,
    ),
    (
        "candidate.promote",
        "source-observations/admin/merge-candidates/:candidateId/promote",
        true,
    ),
    (
        "candidate.split",
        "source-observations/admin/merge-candidates/:candidateId/split",
        true,
    ),
    (
        "candidate.edit",
        "source-observations/admin/merge-candidates/:candidateId/update",
        false,
    ),
    (
        "candidate.ignore",
        "source-observations/admin/merge-candidates/:candidateId/ignore",
        true,
    ),
    (
        "candidate.defer",
        "source-observations/admin/merge-candidates/:candidateId/defer",
        false,
    ),
    (
        "observation.reapply",
        "source-observations/admin/reapply-jobs",
        false,
    ),
    (
        "observation.replay",
        "source-observations/admin/replay-jobs",
        false,
    ),
    ("alias.accept", "alias-equivalence/admin/review", false),
    ("alias.reject", "alias-equivalence/admin/review", false),
    ("alias.revoke", "alias-equivalence/admin/review", false),
    ("alias.defer", "alias-equivalence/admin/review", false),
];

/// What a retirement removes.
const REMOVED: [&str; 22] = [
    "runtime code",
    "API routes",
    "UI modules",
    "product patterns",
    "read-model contracts",
    "clients",
    "route aliases",
    "feature flags",
    "hidden flags",
    "fallback branches",
    "redirects",
    "compatibility aliases",
    "compatibility shims",
    "migration shims",
    "tests",
    "fixtures",
    "seeds",
    "screenshots",
    "documentation",
    "runbooks",
    "release notes",
    "operator instructions",
];
/// What a retirement may not leave behind.
const FORBIDDEN: [&str; 8] = [
    "soft deprecation",
    "compatibility shim",
    "legacy support path",
    "migration of retired admin structure",
    "payload escape hatch",
    "support route still present",
    "documentation-only deprecation",
    "hidden flag fallback",
];
/// The proof of three removals: the key, its name, and what is gone.
const PROOF: [(&str, &str, &str); 3] = [
    (
        "payload-escape-hatch",
        "Payload escape hatch",
        "The payload escape hatch is fully removed across runtime, UI, and stored behavior.",
    ),
    (
        "broad-patch-compatibility",
        "Broad patch compatibility",
        "This compatibility behavior is fully removed; no broad patch route, client, or fallback branch preserves it.",
    ),
    (
        "legacy-selector-pattern",
        "Legacy selector pattern",
        "The legacy selector pattern is fully removed, including its old UX, aliases, and redirects.",
    ),
];

/// What the governance surface reads beside the core.
pub(crate) struct Governance<'a> {
    pub core: &'a Core<'a>,
    /// `validationReadiness` and `lifecycleRecovery`, as they are told.
    pub validation: &'a Value,
    pub recovery: &'a Value,
    pub overview: &'a Value,
    pub triage: &'a Value,
    /// The blockers of the promotion preview.
    pub promotion: Names,
    pub can_manage: bool,
}

impl Governance<'_> {
    /// `importBlockersForSelectedScope`
    fn import(&self) -> Names {
        let mut blockers = Names::default();
        if !self.can_manage {
            blockers.add("permission-denied");
            return blockers;
        }
        let context = self.core.context();
        for (is_missing, blocker) in [
            (&context.provider_key, "provider-selection-required"),
            (&context.unit_key, "unit-selection-required"),
            (&context.import_scope, "import-scope-required"),
        ]
        .map(|(part, blocker)| (truthy(part).is_none(), blocker))
        {
            if is_missing {
                blockers.add(blocker);
            }
        }
        if self.core.selection.active.is_none() {
            blockers.add("missing-active-profile");
        }
        if blockers.is_empty() {
            self.core
                .blockers
                .iter()
                .for_each(|name| blockers.add(name));
            add_jobs(&mut blockers, self.core.active_jobs());
        }
        blockers
    }

    /// `buildActions`: what stands in the way of each command, None for one that is not offered.
    fn command(&self, key: &str) -> Option<(&'static str, Names)> {
        let manage = if self.can_manage {
            "available"
        } else {
            "denied"
        };
        let told = |of: &Value| texts(of, "blockers").into_iter().collect::<Names>();
        let missing = |is_missing: bool, blocker: &str| {
            let mut blockers = Names::default();
            if is_missing {
                blockers.add(blocker);
            }
            blockers
        };
        let blockers = match key {
            "scope.sync" | "observation.replay" => Names::default(),
            "scope.import" => {
                let blockers = self.import();
                let state = if blockers.is_empty() {
                    manage
                } else {
                    "blocked"
                };
                return Some((state, blockers));
            }
            "provider-profile.clone" => {
                let mut blockers = missing(!self.can_manage, "permission-denied");
                if self.core.selection.profile.is_none() {
                    blockers.add("profile-version-missing");
                }
                add_jobs(&mut blockers, self.core.active_jobs());
                blockers
            }
            "provider-profile.activate" => told(&self.validation["activationDecision"]),
            "provider-profile.rollback"
            | "provider-profile.deprecate"
            | "provider-profile.retire" => {
                let mut changes = list(self.recovery, "operations").iter();
                let change = changes.find(|change| text(change, "commandKey") == Some(key));
                let blockers = change.map(told).unwrap_or_default();
                return Some((support::action_state(&blockers, manage), blockers));
            }
            "observation.promote" => self.promotion.clone(),
            "observation.reject" | "observation.defer" => {
                let review = &self.core.review;
                missing(review.observed() + review.changed <= 0, "selection-empty")
            }
            // No page that shows the matrix lists candidates.
            "candidate.promote" | "candidate.split" | "candidate.edit" | "candidate.ignore"
            | "candidate.defer" => missing(true, "selection-empty"),
            "observation.reapply" => {
                let is_missing = self.core.selection.active.is_none();
                missing(is_missing, "profile-version-missing")
            }
            _ => return None,
        };
        let is_denied = blockers.has("permission-denied") || blockers.has("authorization-denied");
        let state = if !is_denied && blockers.has("read-model-unavailable") {
            "unavailable"
        } else {
            support::action_state(&blockers, manage)
        };
        Some((state, blockers))
    }

    /// `governanceRbacMatrixFor`
    fn matrix(&self) -> Vec<Value> {
        let rows = COMMANDS.iter().map(|(key, route, is_confirmed)| {
            let (state, blockers) = self.command(key).unwrap_or_else(|| {
                let (state, blocker) = if self.can_manage {
                    ("unavailable", "unsupported-command")
                } else {
                    ("denied", "permission-denied")
                };
                (state, [blocker].into_iter().collect())
            });
            let is_denied =
                blockers.has("permission-denied") || blockers.has("authorization-denied");
            let state = if is_denied { "denied" } else { state };
            let copy = if state == "denied" {
                "catalog.manage is required; the command remains denied and no bypass is exposed."
                    .to_owned()
            } else {
                format!("catalog.manage checked; command state is {state}.")
            };
            json!({
                "actionKey": key,
                "requiredPermission": "catalog.manage",
                "routePattern": format!("/api/catalog/{route}"),
                "state": state,
                "blockers": blockers.told(),
                "confirmationRequired": is_confirmed,
                "destructive": is_confirmed,
                "deniedCopy": copy,
            })
        });
        rows.collect()
    }

    /// `governanceControlsFor`
    pub fn told(&self, generated_at: &str) -> Value {
        let context = self.core.context();
        let evidence_url = context.supporting_href("audit-evidence");
        let has_overview = !self.overview.is_null();
        let rollout = list(&self.overview["readiness"]["rolloutControls"], "controls");
        let count = |test: &dyn Fn(&Value) -> bool| rollout.iter().filter(|of| test(of)).count();
        let active_stops = count(&|of| text(of, "status") == Some("blocked"));
        // Stops of other units are counted and listed, but do not stop this page's selection.
        let is_stopped = !self.core.stops.is_empty();
        let mut controls: Vec<Value> = rollout
            .iter()
            .map(|of| control(of, &evidence_url))
            .collect();
        controls.push(self.worker(is_stopped, &evidence_url));
        controls.push(removal(&evidence_url));
        let matrix = self.matrix();
        let signals = self.signals(&evidence_url);
        let of = |rows: &[Value], name: &str, wanted: &str| {
            let is_so = |row: &&Value| text(row, name) == Some(wanted);
            rows.iter().filter(is_so).count()
        };
        let degraded = signals.len() - of(&signals, "status", "ready");
        let denied = of(&matrix, "state", "denied");
        let blocked = of(&matrix, "state", "blocked") + of(&matrix, "state", "unsafe");
        let status = if !has_overview && degraded > 0 {
            "degraded"
        } else if is_stopped || denied > 0 || blocked > 0 {
            "blocked"
        } else if active_stops > 0 || degraded > 0 {
            "degraded"
        } else {
            "ready"
        };
        let stops = |command: &[&str]| {
            let mut stops = self.core.stops.iter();
            stops.any(|stop| {
                let commands = commands_of(stop);
                command.iter().any(|key| commands.has(key))
            })
        };
        let observed = ["blocked", "unavailable", "degraded"]
            .into_iter()
            .find(|state| of(&signals, "status", state) > 0);
        json!({
            "status": status,
            "freshness": if has_overview { "fresh" } else { "partial" },
            "generatedAt": generated_at,
            "returnToPrimaryHref": context.back_href(),
            "auditEvidenceUrl": evidence_url,
            "summary": {
                "activeRolloutStops": active_stops,
                "deniedCommands": denied,
                "blockedCommands": blocked,
                "degradedSignals": degraded,
                "alertCount": signals.len(),
                "deletionEvidenceCount": PROOF.len(),
            },
            "rolloutMode": {
                "label": if is_stopped {
                    "Staged rollout stopped"
                } else if rollout.is_empty() {
                    "Launch rollout open"
                } else {
                    "Staged rollout open"
                },
                "state": if is_stopped {
                    "stopped"
                } else if count(&|of| text(of, "status") != Some("open")) > 0 {
                    "degraded"
                } else if rollout.is_empty() {
                    "open"
                } else {
                    "staged"
                },
                "rolloutEnabled": !is_stopped,
                "workerState": if is_stopped {
                    "paused"
                } else if has_overview {
                    "running"
                } else {
                    "unknown"
                },
                "providerEmergencyStopCount": count(&is_quarantined),
                "importKillSwitchActive": stops(&["scope.import"]),
                "promotionKillSwitchActive": stops(&["observation.promote"]),
                "reapplyKillSwitchActive": stops(&["observation.reapply", "observation.replay"]),
            },
            "controls": controls,
            "rbacMatrix": matrix,
            "observability": {
                "status": observed.unwrap_or("ready"),
                "generatedAt": self.overview["generatedAt"],
                "signals": signals,
            },
            "legacyRemovalEvidence": {
                "status": "removed",
                "requiredDisposition": "complete-removal",
                "removedSurfaces": REMOVED,
                "forbiddenSupportPaths": FORBIDDEN,
                "evidence": PROOF.map(|(key, label, detail)| json!({
                    "key": key,
                    "label": label,
                    "status": "removed",
                    "evidenceUrl": evidence_url,
                    "detail": detail,
                })),
                "launchBlockerIfPresent": FORBIDDEN,
            },
        })
    }

    /// `governanceWorkerControlFor`
    fn worker(&self, is_stopped: bool, evidence_url: &str) -> Value {
        let active = self.core.active_jobs();
        let blockers: &[&str] = if is_stopped {
            &["kill-switch-active"]
        } else {
            &[]
        };
        json!({
            "controlId": "catalog-import-worker-state",
            "kind": "worker-pause",
            "label": "Worker pause/resume state",
            "status": if is_stopped { "blocked" } else { "open" },
            "metricKey": "catalog.integration.worker.state",
            "evidenceUrl": evidence_url,
            "commandKeys": ["scope.import", "observation.reapply", "observation.replay"],
            "blockers": blockers,
            "providerKeys": [],
            "unitKeys": [],
            "message": if is_stopped {
                "Worker claims are paused while rollout or emergency-stop controls are blocked."
                    .to_owned()
            } else {
                format!(
                    "Workers are accepting import, reapply, and replay work. Active jobs in scope: {active}."
                )
            },
        })
    }

    /// The signals of `governanceObservabilityFor`.
    fn signals(&self, evidence_url: &str) -> Vec<Value> {
        let has_overview = !self.overview.is_null();
        let total = self.core.jobs.len();
        let failed = self.core.failed_jobs();
        let of_providers = list(self.triage, "providers").iter();
        let options: Vec<&str> = of_providers
            .map(|provider| text(provider, "optionQueryHealth").unwrap_or_default())
            .collect();
        let of_options = if !has_overview || options.is_empty() {
            "unavailable"
        } else {
            let worst = ["blocked", "degraded"].into_iter();
            let mut worst = worst.filter(|state| options.contains(state));
            worst.next().unwrap_or("ready")
        };
        let models = list(self.triage, "readModels");
        let is_any = |freshness: &str| {
            let mut models = models.iter();
            models.any(|model| text(model, "freshness") == Some(freshness))
        };
        let of_models = if !has_overview || is_any("unavailable") {
            "unavailable"
        } else if is_any("partial") || is_any("stale") {
            "degraded"
        } else {
            "ready"
        };
        let told_models: Vec<String> = models
            .iter()
            .map(|model| {
                let of = |name: &str| text(model, name).unwrap_or_default();
                format!("{}:{}", of("queryKey"), of("freshness"))
            })
            .collect();
        let blockers = &self.core.blockers;
        let of_transport = blockers
            .iter()
            .filter(|name| name.contains("provider-transport"));
        let sources = blockers.len() + of_transport.count();
        let unsafe_data = usize::from(blockers.has("security-privacy-blocked"));
        let is_one = |is_so: bool, state: &'static str| if is_so { state } else { "ready" };
        let signal = |key: &str, label: &str, status: &str, stale: bool, rest: [&str; 3]| {
            let [value, threshold, metric] = rest;
            json!({
                "key": key,
                "label": label,
                "status": if stale && status == "ready" { "degraded" } else { status },
                "value": value,
                "threshold": threshold,
                "ownerMetricKey": metric,
                "evidenceUrl": evidence_url,
                "stale": stale,
                "alertLinks": [{ "label": format!("Alert {metric}"), "href": DASHBOARD }],
                "runbookLinks": [{ "label": format!("Runbook {label}"), "href": RUNBOOK }],
            })
        };
        vec![
            signal(
                "option-query-latency",
                "Option query latency",
                of_options,
                !has_overview,
                [
                    &match (options.is_empty(), has_overview) {
                        (false, _) => options.join(", "),
                        (true, true) => "no provider option queries reported".to_owned(),
                        (true, false) => "unavailable".to_owned(),
                    },
                    "p95 stays within provider option query budget",
                    "catalog.integration.option_query.latency",
                ],
            ),
            signal(
                "job-failure-rate",
                "Job failure rate",
                if failed > 0 {
                    "blocked"
                } else if has_overview {
                    "ready"
                } else {
                    "unavailable"
                },
                !has_overview,
                [
                    &format!(
                        "{failed}/{total} failed ({}%)",
                        jobs::percent(&json!(failed), &json!(total))
                    ),
                    "0 failed jobs in selected launch scope",
                    "catalog.integration.jobs.failure_rate",
                ],
            ),
            signal(
                "projection-freshness",
                "Projection freshness",
                of_models,
                of_models != "ready",
                [
                    &told_models.join(", "),
                    "read models are fresh or explicitly degraded",
                    "catalog.integration.projections.freshness",
                ],
            ),
            signal(
                "source-observation-quarantine",
                "Source Observation quarantine",
                is_one(sources > 0, "degraded"),
                !has_overview,
                [
                    &format!("Quarantined or blocked source signals: {sources}"),
                    "0 unresolved quarantine blockers",
                    "catalog.integration.source_observation.quarantine",
                ],
            ),
            signal(
                "data-quarantine",
                "Data quarantine",
                is_one(unsafe_data > 0, "blocked"),
                !has_overview,
                [
                    &format!("Security and privacy quarantine blockers: {unsafe_data}"),
                    "0 unsafe data blockers",
                    "catalog.integration.data_quarantine.count",
                ],
            ),
            // A supporting page lists no observations, so it finds no conflict among them.
            signal(
                "conflict-spike",
                "Conflict spike",
                "ready",
                !self.core.review.has_scopes,
                [
                    "Conflicts: 0. Blocking: 0.",
                    "0 blocking promotion conflicts",
                    "catalog.integration.conflicts.spike",
                ],
            ),
        ]
    }
}

fn is_quarantined(control: &Value) -> bool {
    text(control, "defaultState") == Some("quarantined")
}

/// `governanceControlCommandKeys`: the commands a control's capabilities speak of. One that speaks
/// of none covers imports and promotions.
fn commands_of(control: &Value) -> Names {
    let says = texts(control, "capabilities").join(" ").to_lowercase();
    let mut commands = Names::default();
    for (words, command) in [
        (&["import", "source-observation"][..], "scope.import"),
        (&["promotion", "promote"], "observation.promote"),
        (&["reapply"], "observation.reapply"),
        (&["replay"], "observation.replay"),
    ] {
        if words.iter().any(|word| says.contains(word)) {
            commands.add(command);
        }
    }
    if commands.is_empty() {
        commands.add("scope.import");
        commands.add("observation.promote");
    }
    commands
}

/// `governanceRolloutControlFor`
fn control(control: &Value, evidence_url: &str) -> Value {
    let commands = commands_of(control);
    let (kind, label) = if is_quarantined(control) {
        ("provider-emergency-stop", "Provider emergency stop")
    } else if commands.has("scope.import") {
        ("import-kill-switch", "Provider import kill switch")
    } else if commands.has("observation.promote") {
        ("promotion-kill-switch", "Promotion kill switch")
    } else {
        ("reapply-kill-switch", "Reapply/replay kill switch")
    };
    let is_blocked = text(control, "status") == Some("blocked");
    let blocker = is_blocked.then(|| support::stop_blocker(control));
    json!({
        "controlId": control["controlId"],
        "kind": kind,
        "label": label,
        "status": control["status"],
        "metricKey": control["metricKey"],
        "evidenceUrl": evidence_url,
        "commandKeys": commands.told(),
        "blockers": blocker.into_iter().collect::<Vec<_>>(),
        "providerKeys": control["providerKeys"],
        "unitKeys": control["unitKeys"],
        "message": control["message"],
    })
}

/// `governanceLegacyRemovalControlFor`
fn removal(evidence_url: &str) -> Value {
    json!({
        "controlId": "catalog-retired-compatibility-removal",
        "kind": "legacy-removal",
        "label": "Retired compatibility removal",
        "status": "removed",
        "metricKey": "catalog.integration.retired_surfaces.removed",
        "evidenceUrl": evidence_url,
        "commandKeys": [],
        "blockers": ["raw-json-retired", "legacy-selector-retired"],
        "providerKeys": [],
        "unitKeys": [],
        "message": "Retired payload escape hatches, broad patch behavior, and legacy selectors are deletion evidence only; they are not operator controls.",
    })
}

/// `conflictResolutionAuditEventsFor`: what was changed lately of the selected provider and unit.
pub(crate) fn events<'a>(overview: &'a Value, context: &Context) -> Vec<&'a Value> {
    let is_of = |wanted: &Option<String>, own: Option<&str>| {
        truthy(wanted).is_none_or(|wanted| own == Some(wanted))
    };
    list(&overview["auditLifecycle"], "entries")
        .iter()
        .filter(|entry| {
            let unit = text(entry, "unitKey").filter(|unit| !unit.is_empty());
            is_of(&context.provider_key, text(entry, "providerKey"))
                && (unit.is_none() || is_of(&context.unit_key, unit))
                && matches!(
                    text(entry, "eventName"),
                    Some(
                        "import-job-started"
                            | "reapply-run-executed"
                            | "profile-activated"
                            | "profile-section-edited"
                    )
                )
        })
        .take(8)
        .collect()
}

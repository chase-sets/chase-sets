//! The document of the daily page (`readDailySurface` of `api/admin/primary-workbench-surface-read.ts`
//! and the daily part of `primary-workbench-read-model-composition.ts`). The selection says what else
//! is to be read; the page is made of that. An address with a reference to evidence is not told here.

use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use url::Url;

use crate::{
    actions, audit, authoring, candidates,
    context::{self, Context, Params},
    flow, health,
    observations::Page,
    options::{self, Options},
    page::Core,
    providers, recovery,
    review::Previewed,
    scope::{Row, Scope},
    selected,
    selection::Input,
    support::{Names, is, list, plain, text},
    surface::{self, OVERVIEW, SCOPES, Unfit},
    sync, truthy, validation,
    workset::{self, Workset},
};

pub const OBSERVATIONS: &str = "source-observation-review";
pub const CANDIDATES: &str = "merge-candidate-review";

const LISTED: u64 = 25;
const LISTED_AT_MOST: u64 = 100;
/// The only provider whose requests spend credits.
const SPENDING: &str = "scrydex";

/// A list a page reads beside the others.
#[derive(Clone, Copy, Debug, Default)]
pub enum Listed<'a> {
    #[default]
    NotAsked,
    Unread,
    Read {
        items: &'a [Value],
        total: i64,
    },
}

/// What was read for the selection. A document is null where it was not asked for, does not exist or
/// could not be read.
#[derive(Clone, Copy)]
pub struct Reads<'a> {
    pub observations: Listed<'a>,
    pub candidates: Listed<'a>,
    /// `SourceObservationPromotionOutcomeRecord`
    pub outcome: &'a Value,
    /// `SourceObservationPromotionPreview`
    pub promotion: &'a Value,
    /// `CatalogSyncProviderParticipationPreview`
    pub planned: &'a Value,
    /// The planned units that only an operator who sets a limit can start.
    pub limited: &'a [String],
}

impl Reads<'_> {
    const NONE: Self = Self {
        observations: Listed::NotAsked,
        candidates: Listed::NotAsked,
        outcome: &Value::Null,
        promotion: &Value::Null,
        planned: &Value::Null,
        limited: &[],
    };
}

/// Whether an address asks for evidence beside the page.
pub fn asks_for_evidence(url: &Url) -> bool {
    Params::of(url.query()).get("evidenceRef").is_some()
}

/// Which observations are listed (`dailyReviewPaginationFor`).
#[derive(Clone, Copy, Debug, Default)]
struct Window {
    limit: u64,
    offset: u64,
}

impl Window {
    fn of(context: &Context) -> Self {
        let limit = context.review_limit.unwrap_or(LISTED);
        let limit = limit.clamp(1, LISTED_AT_MOST);
        let offset = context.review_offset.unwrap_or_default();
        Self {
            limit,
            offset: offset / limit * limit,
        }
    }
}

/// What the selection of an address asks to be read.
pub struct Asked {
    pub context: Context,
    /// What the page is made without so far.
    pub failures: Vec<&'static str>,
    /// The query of the observations it lists, where it lists any.
    pub observations: Option<String>,
    window: Window,
}

impl Asked {
    /// `normalizedDailyRouteContext`
    pub fn of(input: &Input<'_>, failures: &[&'static str], now: &str) -> Result<Self, Unfit> {
        let (made, failures) = fitted(input, &Reads::NONE, Window::default(), failures, now)?;
        let own = Context::of(input.url);
        let context = if truthy(&own.provider_key).is_some() {
            &made.context
        } else {
            &own
        };
        let window = Window::of(context);
        let observations = observations(context, &made.scope, window);
        Ok(Self {
            failures,
            observations,
            window,
            context: made.context,
        })
    }

    /// `buildDailyMergeCandidateQuery`
    pub fn candidates(&self) -> String {
        let context = &self.context;
        let scope = context.scope.clone().unwrap_or_default();
        let mut params = Params::default();
        params.set("limit", &LISTED.to_string());
        params.set("offset", "0");
        for (name, value) in [
            ("provider", &scope.provider_key),
            ("language", &scope.language_code),
            ("productLineId", &scope.product_line_id),
            ("productLineName", &scope.product_line_name),
        ] {
            params.set_told(name, value.as_deref());
        }
        let set = truthy(&scope.expansion_id).or(truthy(&scope.expansion_name));
        if let Some(record) = truthy(&context.scope_record_id) {
            params.set("scopeRecordId", record);
        } else if let Some(set) = set {
            params.set("expansionId", set);
            params.set("setId", set);
        }
        let own = [
            &scope.provider_key,
            &scope.language_code,
            &scope.product_line_id,
        ];
        let is_scoped = set.is_some() || own.into_iter().any(|part| truthy(part).is_some());
        params.set_told("syncRunId", self.job().filter(|_| !is_scoped));
        let status = context.filter("status").filter(|status| {
            matches!(
                *status,
                "ready" | "has-conflicts" | "stale" | "deferred" | "rejected" | "promoted"
            )
        });
        params.set_told("status", status);
        params.set_told("search", context.filter("search").map(js::trim));
        params.query()
    }

    /// The job whose result is told.
    pub fn job(&self) -> Option<&str> {
        truthy(&self.context.job_id)
    }

    /// What a promotion of the selection is previewed of, for those who can promote.
    pub fn promotion(&self, can_manage: bool) -> Option<Value> {
        let context = &self.context;
        truthy(&context.promotion_preview_id).filter(|_| can_manage)?;
        Some(json!({
            "observationIds": context.selected_observation_ids,
            "scope": Scope::of_context(context).observations(context),
            "promoteAsDraft": context.promote_as_draft,
        }))
    }

    /// The document, and what it was made without.
    pub fn told(
        &self,
        input: &Input<'_>,
        reads: &Reads<'_>,
        now: &str,
    ) -> Result<(Value, Vec<&'static str>), Unfit> {
        let mut failures = self.failures.clone();
        for (listed, name) in [
            (reads.observations, OBSERVATIONS),
            (reads.candidates, CANDIDATES),
        ] {
            if matches!(listed, Listed::Unread) {
                failures.push(name);
            }
        }
        let (made, failures) = fitted(input, reads, self.window, &failures, now)?;
        Ok((made.document, failures))
    }
}

/// `buildCatalogPrimaryWorkbenchSourceObservationReviewQuery`
fn observations(context: &Context, selected: &Scope, window: Window) -> Option<String> {
    let scope = selected.observations(context);
    let mut params = Params::default();
    params.set("provider", truthy(&context.provider_key)?);
    params.set("limit", &window.limit.to_string());
    params.set("offset", &window.offset.to_string());
    for name in [
        "status",
        "language",
        "productLineId",
        "seriesId",
        "expansionId",
        "setId",
        "search",
    ] {
        params.set_told(name, text(&scope, name));
    }
    Some(params.query())
}

/// `catalogSyncScopeFromReadModel`: what the page's own sync posts, null where the selection names no
/// scope to sync.
pub fn sync_scope(document: &Value) -> Value {
    let sync = &document["catalogSync"];
    let scope = &sync["scope"];
    let reference = &scope["reference"];
    let is_there = |of: &Value, name: &str| !plain(of, name).is_empty();
    if !(is_there(scope, "productDomain")
        && is_there(scope, "languageCode")
        && is_there(reference, "kind")
        && is_there(reference, "scopeRecordId"))
    {
        return Value::Null;
    }
    let units = list(&sync["preview"], "units").iter();
    let units: Vec<&Value> = units.filter(|unit| is_there(unit, "unitKey")).collect();
    let keys = |is_one: &dyn Fn(&Value) -> bool| -> Vec<&Value> {
        let units = units.iter().filter(|unit| is_one(unit));
        units.map(|unit| &unit["unitKey"]).collect()
    };
    let selected = keys(&|unit| is(unit, "selected"));
    // A blocked unit is left to the plan, which knows the provider's own names of the scope.
    let excluded = keys(&|unit| {
        text(unit, "eligibility") == Some("eligible") && !selected.contains(&&unit["unitKey"])
    });
    let mut told = json!({
        "scopeVersion": "catalog-sync-scope-v2",
        "productDomain": scope["productDomain"],
    });
    if is_there(scope, "productForm") {
        told["productForm"] = scope["productForm"].clone();
    }
    told["languageCode"] = scope["languageCode"].clone();
    told["reference"] = json!({
        "kind": reference["kind"],
        "scopeRecordId": reference["scopeRecordId"],
    });
    told["providerParticipation"] = json!({
        "requiredUnitKeys": [],
        "selectedUnitKeys": selected,
        "excludedUnitKeys": excluded,
    });
    told
}

/// The planned units that spend credits: none of them is started where their limits are not known.
pub fn spending(planned: &Value) -> Vec<String> {
    let units = list(planned, "units").iter();
    units
        .filter(|unit| text(unit, "eligibility") == Some("eligible"))
        .filter(|unit| plain(unit, "providerKey").to_lowercase() == SPENDING)
        .map(|unit| plain(unit, "unitKey").to_owned())
        .collect()
}

/// `promotionPreviewHasCompleteCoverage`
fn is_whole(context: &Context, preview: &Value) -> bool {
    let validation = &preview["validation"];
    let covered = list(validation, "coveredObservationIds");
    let covered: Vec<&str> = covered.iter().filter_map(Value::as_str).collect();
    let once: Names = covered.iter().copied().collect();
    let selected = &context.selected_observation_ids;
    let selected_once: Names = selected.iter().map(String::as_str).collect();
    let is_count = |of: &Value, count: usize| of.as_u64() == u64::try_from(count).ok();
    let mut diagnostics = list(validation, "diagnostics").iter();
    truthy(&context.promotion_preview_id).is_some()
        && !plain(preview, "fingerprint").is_empty()
        && is(validation, "promoteAsDraft") == context.promote_as_draft
        && text(validation, "coverage") == Some("complete")
        && validation["continuation"].is_null()
        && !once.is_empty()
        && validation["pageLimit"]
            .as_u64()
            .is_some_and(|limit| u64::try_from(once.len()).is_ok_and(|count| count <= limit))
        && selected_once.len() == selected.len()
        && once.len() == covered.len()
        && is_count(&preview["eligible"], once.len())
        && (selected.is_empty()
            || is_count(&preview["matched"], selected.len())
                && once.iter().all(|id| selected_once.has(id)))
        && !diagnostics.any(|diagnostic| is(diagnostic, "blocking"))
}

/// `promotionResultFromOutcome`, null of no outcome. None where it cannot be told: its counts do not
/// add up, or a reason gives something away.
fn result(outcome: &Value) -> Option<Value> {
    if outcome.is_null() {
        return Some(Value::Null);
    }
    let items = list(outcome, "outcomes");
    let ids = |name: &str| -> Names {
        let ids = items.iter().filter_map(|item| text(item, name));
        ids.filter(|id| !id.is_empty()).collect()
    };
    let of = |status: &str| -> Vec<&Value> {
        let items = items
            .iter()
            .filter(|item| text(item, "status") == Some(status));
        items.map(|item| &item["observationId"]).collect()
    };
    let mut reasons = Names::default();
    for item in items
        .iter()
        .filter(|item| text(item, "status") == Some("failed"))
    {
        let reason =
            catalog_control_plane_readiness::job_failure_reason::redact(plain(item, "reason"));
        if let Some(reason) = reason.ok()? {
            // One cut in the middle of a character is no text here.
            reasons.add(&serde_json::from_str::<String>(reason.get()).ok()?);
        }
    }
    let reasons: Vec<&str> = reasons.iter().take(3).collect();
    let count = |name: &str| outcome[name].as_u64().filter(|count| *count < 1 << 53);
    let (requested, promoted) = (count("requested")?, count("promoted")?);
    let (skipped, failed) = (count("skipped")?, count("failed")?);
    let status = text(outcome, "terminalState");
    let is_fit = ["outcomeId", "jobId", "recordedAt"]
        .iter()
        .all(|name| !plain(outcome, name).is_empty())
        && matches!(status, Some("completed" | "partial" | "failed"))
        && promoted + skipped + failed == requested
        && reasons.iter().all(|reason| surface::is_safe_reason(reason));
    is_fit.then(|| {
        json!({
            "resultId": outcome["outcomeId"],
            "jobId": outcome["jobId"],
            "status": status,
            "requestedCount": requested,
            "promotedCount": promoted,
            "skippedCount": skipped,
            "failedCount": failed,
            "promotedCatalogItemIds": ids("catalogItemId").told(),
            "promotedReferenceIds": ids("referenceRecordId").told(),
            "skippedObservationIds": of("skipped"),
            "failedObservationIds": of("failed"),
            "redactedFailureReasons": reasons,
            "completedAt": outcome["recordedAt"],
            "auditEvidenceIds": [outcome["outcomeId"]],
        })
    })
}

/// A page, with what it selects.
struct Made {
    context: Context,
    scope: Scope,
    document: Value,
}

/// `buildSurfaceReadModelFailSoft`. A read that keeps the document from being made is left out, as few
/// of them as will do.
fn fitted(
    input: &Input<'_>,
    reads: &Reads<'_>,
    window: Window,
    failures: &[&'static str],
    now: &str,
) -> Result<(Made, Vec<&'static str>), Unfit> {
    let is_read = |listed: Listed<'_>| matches!(listed, Listed::Read { .. });
    let optional = [
        (OBSERVATIONS, is_read(reads.observations)),
        (CANDIDATES, is_read(reads.candidates)),
        (OVERVIEW, !input.overview.is_null()),
        (SCOPES, true),
    ];
    for failures in surface::attempts(&optional, failures) {
        let is_left_out = |name: &str| failures.contains(&name);
        let scopes: &[Row] = if is_left_out(SCOPES) {
            &[]
        } else {
            input.scopes
        };
        let input = Input {
            scopes,
            overview: if is_left_out(OVERVIEW) {
                &Value::Null
            } else {
                input.overview
            },
            overview_failed: is_left_out(OVERVIEW),
            ..*input
        };
        let listed = |listed, name| {
            if is_left_out(name) {
                Listed::Unread
            } else {
                listed
            }
        };
        let reads = Reads {
            observations: listed(reads.observations, OBSERVATIONS),
            candidates: listed(reads.candidates, CANDIDATES),
            ..*reads
        };
        if let Some(made) = composed(&input, &reads, window, now) {
            return Ok((made, failures));
        }
    }
    Err(Unfit)
}

/// `buildCatalogPrimaryWorkbenchReadModelForSurface`, of the daily page. The parts of the other pages
/// are made of nothing here: only what they keep an operator from doing counts.
fn composed(input: &Input<'_>, reads: &Reads<'_>, window: Window, now: &str) -> Option<Made> {
    let overview = input.overview;
    let can_manage = input.can_manage;
    let whole = |count: u64| i64::try_from(count).unwrap_or(i64::MAX);
    let core = Core::with(input, |context| {
        let (items, total) = match reads.observations {
            Listed::Read { items, total } => (items, total),
            _ => (&[][..], 0),
        };
        Page {
            rows: Page::of(items, context, can_manage),
            total,
            limit: whole(window.limit),
            offset: whole(window.offset),
            is_read: matches!(reads.observations, Listed::Read { .. }),
            is_unread: matches!(reads.observations, Listed::Unread),
        }
    })
    .ok()?;
    let context = core.context();
    let at = text(overview, "generatedAt").unwrap_or(now);
    let generated_at = json!(at);
    let options = options::told(
        input,
        context,
        core.selection.active,
        &core.blockers,
        &generated_at,
        &[],
    );
    let workset = workset::told(&workset::From {
        input,
        context,
        scope: selected::scope(context, input.profiles, input.scopes),
        jobs: &core.jobs,
        options: options.status,
        generated_at: &generated_at,
    });
    let sync = sync::told(&sync::From {
        context,
        workset: &workset,
        planned: reads.planned,
        limited: reads.limited,
        blockers: &core.blockers,
        controls: list(&overview["readiness"]["rolloutControls"], "controls"),
        can_manage,
        generated_at: &generated_at,
    });
    let candidates = candidates::told(reads.candidates, context, can_manage)?;
    let providers = providers::told(&core, input).ok()?;
    let readiness = core.readiness(input);
    let import_jobs = core.import_jobs(input);
    let review = core.review();
    let promotion = core.promotion_of(
        input,
        Previewed {
            preview: reads.promotion,
            is_whole: is_whole(context, reads.promotion),
        },
    );
    let result = result(reads.outcome)?;

    let without_overview = Input {
        overview: &Value::Null,
        ..*input
    };
    let nothing = Input {
        scopes: &[],
        profiles: &[],
        ..without_overview
    };
    let bare = core.without_profile();
    let authoring = authoring::told(&bare, &nothing, at)?;
    let validation = validation::told(&bare, &nothing, &Value::Null, &authoring, at)?;
    let recovery = recovery::told(&core, &without_overview, &Value::Null, &validation, at)?;
    let mut actions = vec![sync.told["action"].clone()];
    actions.extend(actions::told(&actions::Parts {
        core: &core,
        review: &review,
        candidates: &candidates,
        promotion: &promotion,
        authoring: &authoring,
        validation: &validation,
        recovery: &recovery,
        can_manage,
    }));
    let flow = flow::Parts {
        section: &context.section,
        readiness: &readiness,
        sync_blockers: &sync.blockers,
        import_jobs: &import_jobs,
        review: &review,
        promotion: &promotion,
        result: &result,
        actions: &actions,
    };

    let of_page = health::triage(&Value::Null, context, &core.jobs, now);
    let triage = if is_page_of_scope(input.url, context) {
        of_scope(overview, context, &core.jobs, &workset, now)
    } else {
        of_page.clone()
    };
    let mut unpreviewed = promotion.clone();
    unpreviewed["previewId"] = Value::Null;
    unpreviewed["commandPlanHash"] = Value::Null;
    let audit = audit::told(
        &audit::Sources {
            url: input.url,
            overview: &Value::Null,
            profiles: &[],
            jobs: &[],
            dry_runs: list(&validation, "dryRunEvidence"),
            promotion: &unpreviewed,
            events: &[],
            triage: &of_page,
            generated_at: at,
        },
        &Context::of(input.url),
    );
    let is_fit = surface::is_told_cleanly(context)
        && surface::is_named(&triage)
        && surface::is_redacted(&import_jobs)
        && surface::is_evidence(&audit)
        && is_typed(&options)
        && is_linked(&workset);
    let document = json!({
        "routeContext": context,
        "readiness": readiness,
        "catalogSync": sync.told,
        "importJobs": import_jobs,
        "sourceObservationReview": review,
        "mergeCandidateReview": candidates,
        "promotionPreview": promotion,
        "promotionResult": result,
        "actions": actions,
        "providerScope": { "providers": providers },
        "sourceScopeWorkset": workset.told,
        "sourceOptions": options.told,
        "flow": flow.flow(),
        "dailyStatus": flow.status(),
        "auditEvidence": audit,
        "healthTriage": triage,
    });
    is_fit.then(|| Made {
        context: context.clone(),
        scope: workset.scope,
        document,
    })
}

/// Whether the page is that of the Scope Record it selects.
fn is_page_of_scope(url: &Url, context: &Context) -> bool {
    context.scope_record_id.is_some()
        && context::named_in(url.path(), "/catalog/scopes/") == context.scope_record_id
}

/// What stands in the way of the units that a Scope Record has.
fn of_scope(
    overview: &Value,
    context: &Context,
    jobs: &[Value],
    workset: &Workset,
    now: &str,
) -> Value {
    let units: &[Value] = if workset.is_concrete {
        &workset.units
    } else {
        &[]
    };
    let is_own = |job: &&Value| {
        units.iter().any(|unit| {
            !unit["importScope"].is_null()
                && ["unitKey", "providerKey", "importScope"]
                    .iter()
                    .all(|name| unit[*name] == job[*name])
        })
    };
    let jobs: Vec<Value> = jobs.iter().filter(is_own).cloned().collect();
    let keys = units.iter().map(|unit| plain(unit, "unitKey"));
    let keys: Vec<&str> = keys.filter(|key| !key.is_empty()).collect();
    health::triage_of(overview, context, &jobs, Some(&keys), now)
}

/// `assertPrimaryWorkbenchSourceOptions`, what a profile can bring about.
fn is_typed(options: &Options) -> bool {
    let is_there = |of: &Value, name: &str| !plain(of, name).is_empty();
    let mut kinds = list(&options.told, "optionKinds").iter();
    let mut pages = list(&options.told, "pages").iter();
    kinds.all(|kind| {
        let parent = &kind["parent"];
        ["queryKind", "displayName", "scope"]
            .iter()
            .all(|name| is_there(kind, name))
            && (!is(parent, "required") || is_there(parent, "scope"))
    }) && pages.all(|page| {
        is_there(page, "displayName")
            && ["queryHref", "refreshHref"]
                .iter()
                .all(|name| !context::is_retired(plain(page, name)))
    })
}

/// `assertPrimaryWorkbenchSourceScopeWorkset`, the same way.
fn is_linked(workset: &Workset) -> bool {
    workset.units.iter().all(|unit| {
        let link = plain(unit, "currentWorkbenchHref");
        !plain(unit, "providerKey").is_empty()
            && !plain(unit, "displayName").is_empty()
            && !context::is_retired(link)
            && !link.to_ascii_lowercase().contains("api/")
    })
}

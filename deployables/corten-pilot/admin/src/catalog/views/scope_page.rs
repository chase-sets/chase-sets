//! A scope's page (admin-web's `CatalogScopeDetailPage`): the header, the journey, the coverage
//! matrix, the import-to-promotion section (the daily workbench's banners and stages for the scope,
//! without its import context bar and workset, as admin-web draws them there), the candidate review
//! jobs and the language editions. Every write is a plain form; a reject or revoke's reason is folded under its
//! button (`<details>`), and Propose mapping is a dialog, so the page works without JavaScript.
use corten::prelude::*;
use platform::callout::{Callout, CalloutApart};
use platform::{
    buttons::outline,
    fold::{Fold, FoldLine},
    heading::{Eyebrow, PageTitle, PartTitle, SubTitle},
    theme::gap_1,
    ui::{
        stack::{Gap, Stack as KitStack},
        stats::{Stat, StatTone, Stats as KitStats, StatsSurface},
        table::CellLabel,
    },
};

use super::{
    CatalogDialog, DetailPage, Empty, Toasts, Tone, TonePill, Trigger,
    integrations_page::{AuditDrawer, Pairs, Provenance, state_label, unit_health},
    provider_page::JobActions,
};
use crate::{
    catalog::{
        api::{AliasCandidate, AliasReview, Coverage, CoverageMapping, CoverageRow, PromotionRun, PromotionStatus, ReviewJob},
        attention::ACCEPT_ELIGIBLE,
        daily::{self, Daily, HOME, ImportJob, WorksetUnit, at, with_query},
        integrations::{HealthJob, HealthUnit, evidence_ref},
        provider,
        scope::{
            CONFIDENCES, Condition, Edition, Jobs, Journey, Link, ScopeBack, ScopeScreen, Stage, StageKey, StageStatus,
            url::{self, AliasCommand, MappingInput, ProposeInput, ScopeAt, Via},
        },
        scopes::{
            Promotion, Sync,
            url::{ScopeQuery, Scopes},
        },
    },
    text::{Cat, Pilot},
    views::{SheetRows, TableSheet, small},
};

/// Propose mapping's dialog.
#[derive(Id, Clone, Copy)]
pub struct ScopeProposeDialogId;

/// The page: `at` is its address's query, `notice` the toast of the write before,
/// `back` a refused write's message or Propose mapping's form, and `manage` whether the viewer
/// may write (`catalog.manage`). The words are the request's (`req`).
pub fn scope_page<'a>(
    req: &'a Req,
    screen: &'a ScopeScreen,
    at: &'a ScopeAt,
    notice: Option<String>,
    back: ScopeBack,
    manage: bool,
) -> impl Render + 'a {
    let (t, p): (Cat, Pilot) = (req.t(), req.t());
    let (refused, propose) = match back {
        ScopeBack::Nothing => (None, None),
        ScopeBack::Refused(message) => (Some(message), None),
        ScopeBack::Propose(input, message) => (None, Some((input, message))),
    };
    let s = &screen.scope;
    let id = s.scope_record_id.as_str();
    let scopes = crate::catalog::url::Scopes::default().href();
    let aliases = url::ScopeAliases { id }.href();
    let workspace = workspace(id);
    html! {
        <DetailPage p={p} list={&scopes} list_label={t.scopes_title()} name={&s.name}>
            <ScopePage>
                <ScopeHeader t={t} p={p} screen={screen} refused={refused.as_deref()} />
                <JourneyPart t={t} p={p} screen={screen} />
                <CoveragePart
                    t={t}
                    p={p}
                    id={id}
                    coverage={screen.coverage.as_ref()}
                    propose={propose.as_ref()}
                    kept_ids={at.kept_ids()}
                    manage={manage}
                    via={Via::Scope}
                />
                <HealthPart
                    t={t}
                    p={p}
                    id={id}
                    model={screen.workspace.as_ref().map(|w| &w.read.read_model)}
                    context={&screen.context}
                    manage={manage}
                />
                <WorkspacePart t={t} p={p} req={req} screen={screen} href={&workspace} />
                <JobsPart t={t} p={p} id={id} jobs={screen.jobs.as_ref()} cursor={at.jobs.as_deref()} manage={manage} />
                if let Some(editions) = &screen.editions {
                    <EditionsPart t={t} action={&aliases} editions={editions} manage={manage} />
                }
            </ScopePage>
        </DetailPage>
        <Toasts p={p} notice={notice.as_ref()} />
    }
}

fn lifecycle_tone(status: &str) -> Tone {
    match status {
        "active" => Tone::Success,
        "draft" => Tone::Warning,
        _ => Tone::Neutral,
    }
}

/// The page's parts, with the screen's stylesheet.
#[component(css)]
pub fn ScopePage<C: Render>(children: C) -> impl Render {
    html! { <div class={Page}>{children}</div> }
}

/// The scope's domain and kind, its status, what the page is for, and a refused write's message.
#[component(css = ScopePage)]
fn ScopeHeader<'a>(t: Cat, p: Pilot, screen: &'a ScopeScreen, refused: Option<&'a str>) -> impl Render {
    let s = &screen.scope;
    let eyebrow = t
        .scope_detail_eyebrow(crate::text::cat::ScopeDetailEyebrow {
            product_domain: &s.product_domain,
            scope_kind: &s.scope_kind,
        })
        .to_string();
    html! {
        <div class={Header}>
            <p class={Eyebrow {}}>{&eyebrow}</p>
            <TonePill text={&s.lifecycle_status} tone={lifecycle_tone(&s.lifecycle_status)} />
        </div>
        <p class={Lead}>{t.scope_detail_description()}</p>
        if let Some(message) = refused {
            <div class={(Callout::DANGER, CalloutApart {})} role="alert">
                <p class={BannerTitle}>{p.scope_refused()}</p>
                <p>{message}</p>
            </div>
        }
    }
}

/// The import-to-promotion section: the daily surface for the scope (`ScopeScreen::context`), its
/// banners and stages; their commands post to the daily workbench's routes with the working set,
/// whose `home` lands them back here. A refused one's message is patched into the section's
/// notice. When the surface does not read, the section says so and offers to read it again.
#[component(css = ScopePage)]
fn WorkspacePart<'a>(t: Cat, p: Pilot, req: &'a Req, screen: &'a ScopeScreen, href: &'a str) -> impl Render {
    html! {
        <section class={Part} aria-labelledby="scope-workspace" data-scope-workspace>
            <h2 class={PartTitle {}} id="scope-workspace">{p.scope_workspace_title()}</h2>
            match &screen.workspace {
                Some(workspace) => {
                    <div id={super::DailyRefusalId}></div>
                    <super::Signals t={t} req={req} model={&workspace.read.read_model} context={&screen.context} />
                    <super::Stages t={t} p={p} req={req} screen={workspace} context={&screen.context} />
                    <ScopeEvidence
                        t={t}
                        req={req}
                        id={&screen.scope.scope_record_id}
                        model={&workspace.read.read_model}
                        context={&screen.context}
                    />
                }
                None => {
                    <div class={Callout::WARNING} role="status">
                        <p>{p.scope_workspace_unread()}</p>
                    </div>
                    <a class={Link} href={href}>{p.scope_workspace_open()}</a>
                }
            }
        </section>
    }
}

/// The scope's evidence (admin-web's CatalogEntityEvidenceLinks on Scope Detail): a link for the
/// scope, then each merge candidate, the Catalog Items they map to, each reviewed observation and
/// each job, every one this page with its `evidenceRef`. When the address names one, the audit
/// timeline the API resolved for it follows, open when the API found evidence for it.
#[component(css = ScopePage)]
fn ScopeEvidence<'a>(t: Cat, req: &'a Req, id: &'a str, model: &'a Daily, context: &'a str) -> impl Render {
    let page = url::ScopePage::of(id).href().to_string();
    let base = with_query(context, &[(HOME, None), ("evidenceRef", None)]);
    let link = |kind: &str, of: &str| {
        let href = at(&page, &with_query(&base, &[("evidenceRef", Some(evidence_ref(kind, of, None).as_str()))]));
        (href, format!("{}: {of}", t.wb_audit_title()))
    };
    let mut links = vec![link("scope", id)];
    let candidates = &model.merge_candidate_review.rows;
    links.extend(candidates.iter().map(|c| link("candidate", &c.candidate_id)));
    let mut items: Vec<&str> = candidates.iter().filter_map(|c| c.proposed_mapping.catalog_item_id.as_deref()).collect();
    items.sort_unstable();
    items.dedup();
    links.extend(items.into_iter().map(|item| link("catalog-item", item)));
    links.extend(model.source_observation_review.rows.iter().map(|r| link("source-observation", &r.observation_id)));
    links.extend(model.import_jobs.jobs.iter().map(|j| link("import-job", &j.job_id)));
    let audit = model.audit_evidence.as_ref().filter(|a| a.selection.reference.is_some());
    html! {
        <ul class={EvidenceLinks} data-scope-evidence-links>
            for (href, label) in &links {
                <li><a class={Muted} href={href}>{label}</a></li>
            }
        </ul>
        if let Some(audit) = audit {
            <AuditDrawer t={t} req={req} audit={audit} id="scope-evidence" />
        }
    }
}

/// The scope's page again, to read the workspace again. admin-web's loader needs the same read,
/// so its page could not draw the workspace either.
fn workspace(id: &str) -> String {
    url::ScopePage::of(id).href().to_string()
}

/// The scope's member units and jobs (admin-web's `ScopeHealth`), from the scope's own daily
/// surface (its route context names this scope): each member unit's readiness and recovery with
/// its provider's page, the provenance of the scope health read, and each member job's progress
/// with the retry, resume and cancel the API offers it, posted with the working set so they land
/// back here. A member is a unit of the workset when it names a concrete scope; a job is a member's
/// when its retained row has that unit's provider and import scope. With no member, or a unit or
/// job in the address that is not one, the section says the resolution is unavailable.
#[component(css = ScopePage)]
fn HealthPart<'a>(t: Cat, p: Pilot, id: &'a str, model: Option<&'a Daily>, context: &'a str, manage: bool) -> impl Render {
    let model = model.filter(|m| m.route_context.scope_record_id.as_deref() == Some(id));
    let triage = model.and_then(|m| m.health_triage.as_ref());
    let members: Vec<&WorksetUnit> = model
        .filter(|m| m.source_scope_workset.selected_scope.has_concrete_scope)
        .map(|m| m.source_scope_workset.units.iter().collect())
        .unwrap_or_default();
    let keys: Vec<&str> = members.iter().filter_map(|u| u.unit_key.as_deref()).collect();
    let units: Vec<&HealthUnit> =
        triage.map(|h| h.units.iter().filter(|u| keys.contains(&u.unit_key.as_str())).collect()).unwrap_or_default();
    let member_job = |row: &ImportJob| {
        members.iter().any(|u| {
            u.unit_key == row.unit_key
                && u.provider_key == row.provider_key
                && u.import_scope.is_some()
                && u.import_scope == row.import_scope
        })
    };
    let jobs: Vec<(&HealthJob, &ImportJob)> = match (model, triage) {
        (Some(m), Some(h)) => h
            .recent_jobs
            .iter()
            .filter(|job| job.unit_key.as_deref().is_some_and(|k| keys.contains(&k)))
            .filter_map(|job| {
                let row = m.import_jobs.jobs.iter().find(|row| row.job_id == job.job_id)?;
                m.import_jobs.jobs.iter().any(|row| row.job_id == job.job_id && member_job(row)).then_some((job, row))
            })
            .collect(),
        _ => Vec::new(),
    };
    let route = model.map(|m| &m.route_context);
    let missing = route.is_some_and(|r| {
        r.unit_key.as_deref().is_some_and(|k| !units.iter().any(|u| u.unit_key == k))
            || r.job_id.as_deref().is_some_and(|j| !jobs.iter().any(|(job, _)| job.job_id == j))
    });
    let status = state_label(match triage {
        Some(h) if !units.is_empty() => h.status.as_str(),
        _ => "unavailable",
    });
    let unit_rows: Vec<_> = units
        .iter()
        .map(|u| {
            let query = with_query("", &[("unitKey", Some(u.unit_key.as_str()))]);
            let href = at(&provider::url::Provider { key: &u.provider_key }.href().to_string(), &query);
            let label = t.health_facts_provider_setup(&u.provider_key).to_string();
            (u.unit_key.as_str(), unit_health(t, Some(u)), href, label)
        })
        .collect();
    let job_rows: Vec<_> = jobs
        .iter()
        .map(|(job, row)| {
            let items = vec![
                (job.job_id.as_str(), format!("{} / {}", job.provider_key, job.unit_key.as_deref().unwrap_or_default())),
                (t.wb_health_table_status(), format!("{} / {}", job.operator_status, job.phase)),
                (t.health_facts_progress(), job.progress_label.clone()),
                (t.wb_audit_table_summary(), job.summary.clone()),
                (t.wb_gov_table_metric(), job.owner_metric_key.clone()),
                (t.wb_health_table_next_action(), job.next_action.clone()),
            ];
            let commands = manage && (row.retry_available || row.resume_available || row.cancel_available);
            (*row, items, commands.then(|| at(&daily::url::Job { id: &row.job_id }.href(), context)))
        })
        .collect();
    html! {
        <section class={Part} aria-labelledby="scope-health" data-catalog-scope-health="true">
            <div class={Head}>
                <h2 class={PartTitle {}} id="scope-health">{t.health_facts_scope_title()}</h2>
                <TonePill text={&status} tone={Tone::Neutral} />
            </div>
            for (key, facts, href, label) in &unit_rows {
                <div class={(KitStack { gap: Gap::App }, gap_1(), Stack)} data-catalog-health-unit={*key}>
                    <Pairs items={facts} />
                    <a class={Link} href={href}>{label}</a>
                </div>
            }
            if units.is_empty() || missing {
                <p class={Muted}>{t.attention_resolution_unavailable()}</p>
            }
            if let Some(triage) = triage {
                <Provenance
                    t={t}
                    status={&triage.status}
                    freshness={&triage.freshness}
                    generated_at={triage.generated_at.as_deref()}
                    read_models={&triage.read_models}
                    keys={&["integration-health-summary", "import-job-progress-summary"]}
                />
            }
            for (row, items, action) in &job_rows {
                <div class={(KitStack { gap: Gap::App }, gap_1(), Stack)} data-catalog-scope-health-job={&row.job_id}>
                    <Pairs items={items} />
                    if let Some(action) = action {
                        <JobActions t={t} p={p} job={row} action={action} />
                    }
                </div>
            }
        </section>
    }
}

/// The scope's page with its candidate review open on the blocked candidates.
fn blocked_candidates(id: &str) -> String {
    let query = with_query("", &[("section", Some("source-observation-review")), ("filter.status", Some("has-conflicts"))]);
    format!("{}#wb-candidates", at(&workspace(id), &query))
}

/// The journey (`CatalogScopeJourneyOverviewPanel`): where it is, what its candidates wait for,
/// the counts, and each stage. A Catalog API of the release before does not count the candidates;
/// the journey then says what it said there. While a promotion is queued or running, that leads:
/// what else the journey is waits for it. How the last one ended is said until nothing waits.
#[component(css = ScopePage)]
fn JourneyPart<'a>(t: Cat, p: Pilot, screen: &'a ScopeScreen) -> impl Render {
    let (id, journey) = (screen.scope.scope_record_id.as_str(), &screen.journey);
    let cards = journey.cards.unwrap_or_default();
    let run = screen.promotion.as_ref();
    let open = run.filter(|run| run.is_open());
    let ended = run.filter(|run| !run.is_open() && !journey.complete);
    // Nothing may be promoted while the scope is imported, so nothing here says to. A banner that asks for something else
    // stays.
    let importing = journey.importing && open.is_none();
    let import_leads = importing && matches!(journey.condition, Condition::Empty | Condition::ProjectionLag | Condition::Ready);
    let (status, tone, banner, title, description) = match journey.condition {
        _ if import_leads => {
            (t.scope_detail_journey_status_importing(), Tone::Info, Callout::INFO, t.wb_merge_bulk_promotion_importing(), "")
        }
        Condition::Empty => (
            t.scope_detail_journey_status_empty(),
            Tone::Neutral,
            Callout::INFO,
            t.scope_detail_journey_banner_empty_title(),
            t.scope_detail_journey_banner_empty_description(),
        ),
        Condition::PartialFailure => (
            t.scope_detail_journey_status_partial_failure(),
            Tone::Warning,
            Callout::WARNING,
            t.scope_detail_journey_banner_partial_failure_title(),
            t.scope_detail_journey_banner_partial_failure_description(),
        ),
        Condition::Blocked => (
            t.scope_detail_journey_status_blocked(),
            Tone::Danger,
            Callout::DANGER,
            t.scope_detail_journey_banner_blocked_title(),
            t.scope_detail_journey_banner_blocked_description(),
        ),
        Condition::Conflict => (
            t.scope_detail_journey_status_conflict(),
            Tone::Warning,
            Callout::WARNING,
            t.scope_detail_journey_banner_conflict_title(),
            if journey.pending > 0 || journey.cards.is_none() {
                t.scope_detail_journey_banner_conflict_description()
            } else {
                ""
            },
        ),
        Condition::ProjectionLag => (
            t.scope_detail_journey_status_projection_lag(),
            Tone::Warning,
            Callout::WARNING,
            t.scope_detail_journey_banner_projection_lag_title(),
            t.scope_detail_journey_banner_projection_lag_description(),
        ),
        Condition::Ready if journey.complete => (
            t.scope_detail_journey_status_complete(),
            Tone::Success,
            Callout::SUCCESS,
            t.scope_detail_journey_banner_complete_title(),
            "",
        ),
        Condition::Ready if journey.newer > 0 && cards.ready == 0 => (
            t.scope_detail_journey_promotion_again_status(),
            Tone::Info,
            Callout::INFO,
            t.scope_detail_journey_promotion_again_title(),
            "",
        ),
        Condition::Ready if journey.cards.is_some_and(|c| c.ready == 0) => (
            t.scope_detail_journey_status_no_candidates(),
            Tone::Neutral,
            Callout::INFO,
            t.scope_detail_journey_banner_no_candidates_title(),
            t.scope_detail_journey_banner_no_candidates_description(),
        ),
        Condition::Ready => (
            t.scope_detail_journey_status_ready(),
            Tone::Success,
            Callout::SUCCESS,
            t.scope_detail_journey_banner_ready_title(),
            t.scope_detail_journey_banner_ready_description(),
        ),
    };
    let partial = journey.condition == Condition::PartialFailure;
    let (status, tone, banner, title, description) = match open.map(|run| run.status) {
        None => (status, tone, banner, title, description),
        Some(open) => {
            let description = if partial { description } else { "" };
            let (status, title) = if open == PromotionStatus::Queued {
                (t.scope_detail_journey_status_promotion_queued(), t.scope_detail_journey_promotion_queued_title())
            } else {
                (t.scope_detail_journey_status_promotion_running(), t.scope_detail_journey_promotion_running_title())
            };
            (status, Tone::Info, Callout::INFO, title, description)
        }
    };
    let mut waiting = Vec::new();
    if let Some(run) = open {
        waiting.extend(promotion_progress(t, run));
    }
    if importing && !import_leads {
        waiting.push(t.wb_merge_bulk_promotion_importing().to_owned());
    }
    if journey.complete && open.is_none() && !importing {
        waiting.push(t.scope_detail_journey_banner_complete_description(cards.promoted).to_string());
    }
    if cards.blocked > 0 {
        waiting.push(t.scope_detail_journey_banner_blocked_candidates(cards.blocked).to_string());
    }
    if cards.stale > 0 && !importing {
        waiting.push(t.scope_detail_journey_banner_stale_candidates(cards.stale).to_string());
    }
    if cards.ready > 0 && open.is_none() {
        waiting.push(t.scope_detail_journey_banner_ready_candidates(cards.ready).to_string());
    }
    if journey.newer > 0 && !importing {
        waiting.push(t.scope_detail_journey_promotion_again_cards(journey.newer).to_string());
    }
    waiting.extend(ended.into_iter().flat_map(|run| promotion_end(t, run)));
    let job = open.or(ended).and_then(|run| promotion_job(t, run, screen.jobs.as_ref()));
    let blocked = (cards.blocked > 0).then(|| blocked_candidates(id));
    let stats = [
        (t.scope_detail_journey_stat_editions(), journey.editions),
        (t.scope_detail_journey_stat_linked(), journey.linked),
        (t.scope_detail_journey_stat_pending(), journey.pending),
    ];
    html! {
        <section class={Part} aria-labelledby="scope-journey">
            <div class={Head}>
                <h2 class={PartTitle {}} id="scope-journey">{t.scope_detail_journey_title()}</h2>
                <TonePill text={status} tone={tone} />
            </div>
            <p class={Muted}>{t.scope_detail_journey_description()}</p>
            <div class={banner} role="status">
                <p class={BannerTitle}>{title}</p>
                if !description.is_empty() {
                    <p>{description}</p>
                }
                for line in &waiting {
                    <p>{line}</p>
                }
                if let Some(href) = &blocked {
                    <a class={Link} href={href}>{t.scope_detail_journey_banner_blocked_candidates_link()}</a>
                }
                if let Some((href, label)) = &job {
                    <a class={Link} href={href}>{*label}</a>
                }
            </div>
            <Counts items={&stats} />
            <ol class={Stages} aria-label={p.scope_stages()}>
                for stage in &journey.stages {
                    <StageItem t={t} p={p} stage={stage} journey={journey} open={open} />
                }
            </ol>
        </section>
    }
}

/// What the banner says of a promotion that is queued or running: what runs before it, or how far it is.
fn promotion_progress(t: Cat, run: &PromotionRun) -> Vec<String> {
    let mut lines = Vec::new();
    if run.status == PromotionStatus::Running {
        let done = crate::text::cat::ScopeDetailJourneyPromotionRunningProgress { completed: run.completed, total: run.total };
        lines.push(t.scope_detail_journey_promotion_running_progress(done).to_string());
        if run.failed > 0 {
            lines.push(t.scope_detail_journey_promotion_running_failed(run.failed).to_string());
        }
    } else if run.ahead > 0 {
        lines.push(t.scope_detail_journey_promotion_queued_ahead(run.ahead).to_string());
    } else {
        lines.push(t.scope_detail_journey_promotion_queued_next().to_owned());
    }
    lines.push(t.scope_detail_journey_promotion_reload().to_owned());
    if run.own_job_id.is_none() {
        lines.push(t.scope_detail_journey_promotion_of_someone_else().to_owned());
    }
    lines
}

/// How the last promotion ended, when it left something: that it did not finish, and its failed candidates.
fn promotion_end(t: Cat, run: &PromotionRun) -> Vec<String> {
    use crate::text::cat::{ScopeDetailJourneyPromotionLastCancelled, ScopeDetailJourneyPromotionLastStopped};
    let (completed, total) = (run.completed, run.total);
    let mut lines = Vec::new();
    if run.status == PromotionStatus::Cancelled {
        let done = ScopeDetailJourneyPromotionLastCancelled { completed, total };
        lines.push(t.scope_detail_journey_promotion_last_cancelled(done).to_string());
    }
    if run.status == PromotionStatus::Failed {
        let done = ScopeDetailJourneyPromotionLastStopped { completed, total };
        lines.push(t.scope_detail_journey_promotion_last_stopped(done).to_string());
    }
    if run.failed > 0 {
        lines.push(t.scope_detail_journey_promotion_last_failures(run.failed).to_string());
    }
    lines
}

/// The link to the promotion in the page's job list, which only has the viewer's own jobs: the job while it is open or
/// when it stopped early, and why its candidates failed.
fn promotion_job(t: Cat, run: &PromotionRun, jobs: Option<&Jobs>) -> Option<(String, &'static str)> {
    let own = run.own_job_id.as_deref()?;
    let label = if run.is_open() || run.status == PromotionStatus::Failed {
        t.scope_detail_journey_promotion_job_link()
    } else if run.failed > 0 {
        t.scope_detail_journey_promotion_last_failures_link()
    } else {
        return None;
    };
    let mut listed = jobs.into_iter().flat_map(|jobs| jobs.active.iter().chain(&jobs.failed).chain(&jobs.completed));
    let href = if listed.any(|job| job.job_id == own) { format!("#{}", job_anchor(own)) } else { "#scope-jobs".to_owned() };
    Some((href, label))
}

/// The id of a job's row.
fn job_anchor(job_id: &str) -> String {
    format!("review-job-{job_id}")
}

/// Counts, as `StatGrid` shows them: the kit's `Stats`.
#[component(css = ScopePage)]
fn Counts<'a>(items: &'a [(&'a str, usize)]) -> impl Render {
    html! {
        <dl class={KitStats { surface: StatsSurface::Cards }}>
            for (label, value) in items {
                <Stat label={label} value={*value} note="" tone={StatTone::Neutral} />
            }
        </dl>
    }
}

/// What the candidate review step says: each kind of candidate that still waits, with its count. A ready one does not
/// while its scope is being promoted.
fn candidate_step(t: Cat, journey: &Journey, promoting: bool) -> String {
    let cards = journey.cards.unwrap_or_default();
    let mut waits = Vec::new();
    if cards.blocked > 0 {
        waits.push(t.scope_detail_journey_stage_candidates_description_blocked(cards.blocked).to_string());
    }
    if cards.ready > 0 && !promoting {
        waits.push(t.scope_detail_journey_stage_candidates_description_ready(cards.ready).to_string());
    }
    if cards.stale > 0 {
        waits.push(t.scope_detail_journey_stage_candidates_description_stale(cards.stale).to_string());
    }
    if journey.pending > 0 {
        waits.push(t.scope_detail_journey_stage_candidates_description_pending(journey.pending).to_string());
    }
    if !waits.is_empty() {
        return waits.join(". ");
    }
    match journey.cards {
        None => t.scope_detail_journey_stage_candidates_description_clear(),
        Some(cards) if cards.total == 0 => t.scope_detail_journey_stage_candidates_description_none(),
        Some(_) => t.scope_detail_journey_stage_candidates_description_done(),
    }
    .to_owned()
}

/// A stage of the journey (`PageStepper`'s item): its label, what it says, and its status.
#[component(css = ScopePage)]
fn StageItem<'a>(t: Cat, p: Pilot, stage: &'a Stage, journey: &'a Journey, open: Option<&'a PromotionRun>) -> impl Render {
    let (label, description) = match stage.key {
        StageKey::Coverage => (
            t.scope_detail_journey_stage_coverage_label(),
            t.scope_detail_journey_stage_coverage_description(journey.editions).to_string(),
        ),
        StageKey::Sync => (
            t.scope_detail_journey_stage_sync_label(),
            match journey.sync {
                Sync::Fresh => t.scope_detail_journey_stage_sync_description_fresh(),
                Sync::Stale => t.scope_detail_journey_stage_sync_description_stale(),
            }
            .to_owned(),
        ),
        StageKey::Jobs => (
            t.scope_detail_journey_stage_jobs_label(),
            match open {
                Some(run) if run.status == PromotionStatus::Running => t
                    .scope_detail_journey_stage_jobs_description_running(
                        crate::text::cat::ScopeDetailJourneyStageJobsDescriptionRunning {
                            completed: run.completed,
                            total: run.total,
                        },
                    )
                    .to_string(),
                Some(_) => t.scope_detail_journey_stage_jobs_description_queued().to_owned(),
                None => t.scope_detail_journey_stage_jobs_description().to_owned(),
            },
        ),
        StageKey::Candidates => (t.scope_detail_journey_stage_candidates_label(), candidate_step(t, journey, open.is_some())),
        StageKey::Promotion => (
            t.scope_detail_journey_stage_promotion_label(),
            match (journey.promotion, journey.cards) {
                (Promotion::Live | Promotion::Unpublished, Some(cards)) if cards.total > 0 => {
                    let progress = t.scope_detail_journey_stage_promotion_description_progress(
                        crate::text::cat::ScopeDetailJourneyStagePromotionDescriptionProgress {
                            promoted: cards.promoted,
                            total: cards.total,
                        },
                    );
                    if journey.newer > 0 {
                        format!("{progress}. {}", t.scope_detail_journey_stage_promotion_description_again(journey.newer))
                    } else {
                        progress.to_string()
                    }
                }
                (Promotion::Live, None) => t.scope_detail_journey_stage_promotion_description_live().to_owned(),
                (Promotion::Live | Promotion::Unpublished, _) => {
                    t.scope_detail_journey_stage_promotion_description_unpublished().to_owned()
                }
                (Promotion::Deprecated, _) => t.scope_detail_journey_stage_promotion_description_deprecated().to_owned(),
                (Promotion::Archived, _) => t.scope_detail_journey_stage_promotion_description_archived().to_owned(),
            },
        ),
    };
    let (status, mark) = match stage.status {
        StageStatus::Complete => (p.scope_stage_complete(), "complete"),
        StageStatus::Current => (p.scope_stage_current(), "current"),
        StageStatus::Upcoming => (p.scope_stage_upcoming(), "upcoming"),
        StageStatus::Blocked => (p.scope_stage_blocked(), "blocked"),
    };
    html! {
        <li class={Stage} data-status={mark} aria-current={(stage.status == StageStatus::Current).then_some("step")}>
            <span class={Mark} aria-hidden="true"></span>
            <span class={StageText}>
                <strong>{label}</strong>
                <span class={Muted}>{&description}</span>
                <span class={StageStatusText}>{status}</span>
            </span>
        </li>
    }
}

fn coverage_tone(state: &str) -> Tone {
    match state {
        "available" => Tone::Warning,
        "mapped" | "synced" => Tone::Info,
        "settled" => Tone::Success,
        _ => Tone::Neutral,
    }
}

/// A row of the coverage matrix.
struct CoverageLine<'a> {
    provider: &'a str,
    /// The provider unit the row decides about; none for what a provider with several has in all.
    unit: Option<&'a str>,
    state: &'a str,
    mapping: Option<&'a CoverageMapping>,
    /// The observations synced and settled, which are counted for the provider and not for each unit.
    counts: Option<(u64, u64)>,
}

/// A provider's rows: one that names its unit, or with several units what the provider has in all and
/// then each unit with the decision on its own mapping.
fn coverage_lines(row: &CoverageRow) -> Vec<CoverageLine<'_>> {
    let counts = Some((row.synced_observations, row.promoted_observations));
    let provider = row.provider_key.as_str();
    if row.mappings.len() + row.units_without_mapping.len() < 2 {
        let (unit, mapping) = (row.unit_key.as_deref(), row.mapping.as_ref());
        return vec![CoverageLine { provider, unit, state: &row.state, mapping, counts }];
    }
    let units = row.mappings.iter().map(|mapping| CoverageLine {
        provider,
        unit: mapping.unit_key.as_deref(),
        state: match mapping.review_status.as_deref() {
            Some("accepted" | "auto-accepted") => "mapped",
            Some("proposed") => "available",
            Some(decided @ ("rejected" | "revoked")) => decided,
            _ => "not-offered",
        },
        mapping: Some(mapping),
        counts: None,
    });
    let missing = row.units_without_mapping.iter().map(|unit| CoverageLine {
        provider,
        unit: Some(unit),
        state: "not-offered",
        mapping: None,
        counts: None,
    });
    let all = CoverageLine { provider, unit: None, state: &row.state, mapping: None, counts };
    std::iter::once(all).chain(units).chain(missing).collect()
}

/// The coverage matrix (`CatalogScopeCoverageMatrixPanel`): its counts, its commands, and each
/// provider's row. A coverage that could not be read is its banner, never an empty table. `via`
/// is the page it is on, which its writes answer with, and `kept_ids` how many items kept a product
/// id when a mapping was just replaced.
#[component(css = ScopePage)]
pub fn CoveragePart<'a>(
    t: Cat,
    p: Pilot,
    id: &'a str,
    coverage: Option<&'a Coverage>,
    propose: Option<&'a (ProposeInput, String)>,
    kept_ids: Option<u32>,
    manage: bool,
    via: Via,
) -> impl Render {
    let kept = kept_ids.map(|count| p.scope_mapping_replaced_ids(count).to_string());
    let via = url::ViaQuery { via: (via == Via::Coverage).then_some(via) };
    let rows: &[CoverageRow] = coverage.map_or(&[], |c| c.providers.as_slice());
    let count = |state: &str| rows.iter().filter(|r| r.state == state).count();
    let (mapped, synced, settled) = (count("mapped"), count("synced"), count("settled"));
    let lines: Vec<CoverageLine> = rows.iter().flat_map(coverage_lines).collect();
    let available: Vec<&str> =
        lines.iter().filter(|l| l.state == "available").filter_map(|l| Some(l.mapping?.mapping_id.as_str())).collect();
    let draft = coverage.is_some_and(|c| c.lifecycle_status == "draft");
    let action = url::ScopeCoverage { id, via }.href();
    let propose_action = url::ScopePropose { id, via }.href();
    let f = MappingInput::FIELDS;
    let mapped_text = t.scope_detail_coverage_summary_mapped(mapped).to_string();
    let synced_text = t.scope_detail_coverage_summary_synced(synced).to_string();
    let settled_text = t.scope_detail_coverage_summary_settled(settled).to_string();
    let accept_all = t.coverage_accept_all_available(available.len()).to_string();
    let head = [
        t.coverage_provider(),
        t.coverage_coverage(),
        t.coverage_confidence(),
        t.coverage_synced_observations(),
        t.coverage_settled_observations(),
        "",
    ];
    html! {
        <section class={Part} aria-labelledby="scope-coverage">
            <div class={Head}>
                <h2 class={PartTitle {}} id="scope-coverage">{t.coverage_coverage_matrix()}</h2>
                <span class={Pills}>
                    <TonePill text={&mapped_text} tone={if mapped > 0 { Tone::Info } else { Tone::Neutral }} />
                    <TonePill text={&synced_text} tone={if synced > 0 { Tone::Info } else { Tone::Neutral }} />
                    <TonePill text={&settled_text} tone={if settled > 0 { Tone::Success } else { Tone::Neutral }} />
                </span>
            </div>
            if let Some(kept) = &kept {
                <div class={Callout::WARNING} role="status" data-mapping-replaced="ids-kept">
                    <p class={BannerTitle}>{p.scope_mapping_replaced()}</p>
                    <p>{kept}</p>
                    <p>{p.scope_mapping_replaced_next()}</p>
                </div>
            }
            if manage && coverage.is_some() {
                <div class={Actions}>
                    if draft {
                        <form method="post" action={&url::ScopePublish { id, via }.href()}>
                            <button type="submit" class={small::primary()}>{t.coverage_confirm_canonical_record()}</button>
                        </form>
                    }
                    if !available.is_empty() {
                        <form method="post" action={&action}>
                            <input type="hidden" name={f.intent} value="accept">
                            <input type="hidden" name={f.mapping_ids} value={&available.join(",")}>
                            <input type="hidden" name={f.all} value="1">
                            // A draft's one filled action is the publish that has to come first.
                            <button type="submit" class={if draft { small::outline() } else { small::primary() }}>
                                {&accept_all}
                            </button>
                        </form>
                    }
                    <Trigger dialog={ScopeProposeDialogId} label={t.coverage_propose_mapping()} secondary={true} />
                </div>
            }
            match coverage {
                None => {
                    <div class={Callout::WARNING} role="status">
                        <p class={BannerTitle}>{t.scope_detail_coverage_partial_title()}</p>
                        <p>{t.scope_detail_coverage_partial_description()}</p>
                    </div>
                }
                Some(_) => {
                    if draft {
                        <div class={Callout::WARNING} role="status">
                            <p class={BannerTitle}>{t.coverage_draft_banner_title()}</p>
                            <p>{t.coverage_draft_banner_description()}</p>
                        </div>
                    }
                    if rows.is_empty() {
                        <Empty title={t.coverage_no_coverage_yet()} description="" />
                    } else {
                        <SheetRows sheet={TableSheet::PLAIN} label={t.coverage_coverage_matrix()} head={&head}>
                            for line in &lines {
                                <CoverageRowView
                                    t={t}
                                    row={line}
                                    action={&action}
                                    propose_action={&propose_action}
                                    manage={manage}
                                />
                            }
                        </SheetRows>
                    }
                }
            }
            if manage {
                <ProposeDialog t={t} p={p} action={&url::ScopePropose { id, via }.href()} back={propose} />
            }
        </section>
    }
}

/// A row: its provider and unit, its state, confidence and counts, and what can be done with its mapping.
#[component(css = ScopePage)]
fn CoverageRowView<'a>(t: Cat, row: &'a CoverageLine<'a>, action: &'a str, propose_action: &'a str, manage: bool) -> impl Render {
    let f = MappingInput::FIELDS;
    let mapping = row.mapping;
    let count = |of: fn((u64, u64)) -> u64| row.counts.map_or("\u{2014}".to_owned(), |counts| of(counts).to_string());
    let (synced, settled) = (count(|counts| counts.0), count(|counts| counts.1));
    let reviewable = matches!(row.state, "mapped" | "synced" | "settled");
    let commands = mapping.filter(|_| manage).is_some() && (row.state == "available" || reviewable);
    let no_equivalent = manage && row.unit.is_some() && !reviewable;
    html! {
        <tr>
            <td>
                <CellLabel>{t.coverage_provider()}</CellLabel>
                <span class={(KitStack { gap: Gap::App }, gap_1(), Stack)}>
                    <span>{row.provider}</span>
                    if let Some(unit) = row.unit {
                        <span class={Muted}>{unit}</span>
                    }
                </span>
            </td>
            <td>
                <CellLabel>{t.coverage_coverage()}</CellLabel>
                <TonePill text={row.state} tone={coverage_tone(row.state)} />
            </td>
            <td>
                <CellLabel>{t.coverage_confidence()}</CellLabel>
                {mapping.map_or("\u{2014}", |m| match m.disposition.as_deref() {
                    Some("no-equivalent") => t.coverage_disposition_no_equivalent(),
                    Some(disposition) => disposition,
                    None => m.confidence.as_str(),
                })}
            </td>
            <td>
                <CellLabel>{t.coverage_synced_observations()}</CellLabel>
                {&synced}
            </td>
            <td>
                <CellLabel>{t.coverage_settled_observations()}</CellLabel>
                {&settled}
            </td>
            <td class={(!commands && !no_equivalent).then_some(Blank)}>
                if let Some(m) = mapping.filter(|_| manage) {
                    <div class={RowActions}>
                        if row.state == "available" {
                            <form method="post" action={action}>
                                <input type="hidden" name={f.intent} value="accept">
                                <input type="hidden" name={f.mapping_ids} value={&m.mapping_id}>
                                <button type="submit" class={small::outline()}>{t.coverage_accept()}</button>
                            </form>
                            <ReasonForm
                                t={t}
                                action={action}
                                intent="reject"
                                mapping={&m.mapping_id}
                                label={t.coverage_reject()}
                                title={t.coverage_reject_mapping()}
                            />
                        } else if reviewable {
                            <ReasonForm
                                t={t}
                                action={action}
                                intent="revoke"
                                mapping={&m.mapping_id}
                                label={t.coverage_revoke()}
                                title={t.coverage_revoke_mapping()}
                            />
                        }
                    </div>
                }
                if no_equivalent {
                    <NoEquivalentForm
                        t={t}
                        action={propose_action}
                        provider={row.provider}
                        unit={row.unit.unwrap_or_default()}
                    />
                }
            </td>
        </tr>
    }
}

/// A no-equivalent proposal for a provider row whose planner unit is known. The provider and unit
/// are supplied by the API so this one-submit form needs no operator-entered identifiers.
#[component(css = ScopePage)]
fn NoEquivalentForm<'a>(t: Cat, action: &'a str, provider: &'a str, unit: &'a str) -> impl Render {
    let f = ProposeInput::FIELDS;
    html! {
        <details class={Ask}>
            <summary class={small::outline()}>{t.coverage_disposition_no_equivalent()}</summary>
            <form method="post" action={action} class={ReasonForm} aria-label={t.coverage_disposition_no_equivalent()}>
                <input type="hidden" name={f.provider_key} value={provider}>
                <input type="hidden" name={f.unit_key} value={unit}>
                <input type="hidden" name={f.disposition} value="no-equivalent">
                <input type="hidden" name={f.accept} value="1">
                <label class={Field}>
                    <span class={Label}>{t.coverage_disposition_reason()}</span>
                    <input type="text" name={f.disposition_reason} required>
                </label>
                <p class={Hint}>{t.coverage_reason_required()}</p>
                <button type="submit" class={small::primary()}>{t.coverage_confirm()}</button>
            </form>
        </details>
    }
}

/// A reject or revoke: its button opens the reason it needs and the confirm.
#[component(css = ScopePage)]
fn ReasonForm<'a>(t: Cat, action: &'a str, intent: &'a str, mapping: &'a str, label: &'a str, title: &'a str) -> impl Render {
    let f = MappingInput::FIELDS;
    html! {
        <details class={Ask}>
            <summary class={small::outline()}>{label}</summary>
            <form method="post" action={action} class={ReasonForm} aria-label={title}>
                <input type="hidden" name={f.intent} value={intent}>
                <input type="hidden" name={f.mapping_ids} value={mapping}>
                <label class={Field}>
                    <span class={Label}>{t.coverage_reason()}</span>
                    <input type="text" name={f.reason} required>
                </label>
                <p class={Hint}>{t.coverage_reason_required()}</p>
                <button type="submit" class={small::destructive()}>{t.coverage_confirm()}</button>
            </form>
        </details>
    }
}

/// Propose mapping's form before anything is typed.
static BLANK: ProposeInput = ProposeInput {
    provider_key: String::new(),
    unit_key: String::new(),
    set_id: String::new(),
    set_name: String::new(),
    confidence: String::new(),
    accept: String::new(),
    disposition: String::new(),
    disposition_reason: String::new(),
};

/// Propose mapping: a provider's unit for this scope, by its set id or name, at a confidence;
/// Propose & accept accepts it too. Drawn open with its message when it came back.
#[component(css = ScopePage)]
fn ProposeDialog<'a>(t: Cat, p: Pilot, action: &'a str, back: Option<&'a (ProposeInput, String)>) -> impl Render {
    let f = ProposeInput::FIELDS;
    let (input, message) = back.map_or((&BLANK, None), |(input, message)| (input, Some(message.as_str())));
    let confidences = [
        (CONFIDENCES[0], t.coverage_confidence_exact()),
        (CONFIDENCES[1], t.coverage_confidence_high()),
        (CONFIDENCES[2], t.coverage_confidence_manual()),
    ];
    let chosen = if input.confidence.is_empty() { "manual" } else { input.confidence.as_str() };
    html! {
        <CatalogDialog
            p={p}
            id={ScopeProposeDialogId}
            title={t.coverage_propose_mapping()}
            description={None}
            open={back.is_some()}
            close={p.catalog_close()}
        >
            <form method="post" action={action} class={Propose}>
                if let Some(message) = message.filter(|m| !m.is_empty()) {
                    <p class={Callout::DANGER} role="alert">{message}</p>
                }
                <label class={Field}>
                    <span class={Label}>{t.coverage_provider_key()}</span>
                    <input type="text" name={f.provider_key} value={&input.provider_key} required>
                </label>
                <label class={Field}>
                    <span class={Label}>{t.coverage_unit_key()}</span>
                    <input type="text" name={f.unit_key} value={&input.unit_key} required>
                </label>
                <label class={Field}>
                    <span class={Label}>{t.coverage_provider_set_id()}</span>
                    <input type="text" name={f.set_id} value={&input.set_id}>
                </label>
                <label class={Field}>
                    <span class={Label}>{t.coverage_provider_set_name()}</span>
                    <input type="text" name={f.set_name} value={&input.set_name}>
                </label>
                <label class={Field}>
                    <span class={Label}>{t.coverage_confidence()}</span>
                    <select name={f.confidence}>
                        for (value, text) in &confidences {
                            <option value={*value} selected={*value == chosen}>{*text}</option>
                        }
                    </select>
                </label>
                <div class={Buttons}>
                    <button type="submit" class={small::outline()}>{t.coverage_propose()}</button>
                    <button type="submit" class={small::primary()} name={f.accept} value="1">
                        {t.coverage_propose_and_accept()}
                    </button>
                </div>
            </form>
        </CatalogDialog>
    }
}

fn job_tone(status: &str) -> Tone {
    match status {
        "running" => Tone::Info,
        "completed" => Tone::Success,
        "failed" => Tone::Danger,
        _ => Tone::Neutral,
    }
}

/// The candidate review jobs (`CatalogScopeCandidateReviewJobsPanel`): active, failed or cancelled
/// and a page of completed jobs, with the pages around it. Jobs that could not be read are the banner alone.
#[component(css = ScopePage)]
fn JobsPart<'a>(t: Cat, p: Pilot, id: &'a str, jobs: Option<&'a Jobs>, cursor: Option<&'a str>, manage: bool) -> impl Render {
    let head = [
        t.scope_detail_candidate_review_jobs_column_job(),
        t.scope_detail_candidate_review_jobs_column_status(),
        t.scope_detail_candidate_review_jobs_column_counts(),
        t.scope_detail_candidate_review_jobs_column_catalog_items(),
    ];
    let first = cursor.map(|_| url::ScopePage::of(id).href());
    let next = jobs
        .and_then(|j| j.next.as_deref())
        .map(|c| url::ScopePage { id, at: ScopeAt { jobs: Some(c.to_owned()), ..ScopeAt::default() } }.href());
    html! {
        <section class={Part} aria-labelledby="scope-jobs" data-catalog-candidate-review-jobs>
            <h2 class={PartTitle {}} id="scope-jobs">{t.scope_detail_candidate_review_jobs_title()}</h2>
            <p class={Muted}>{t.scope_detail_candidate_review_jobs_description()}</p>
            match jobs {
                None => {
                    <div class={Callout::WARNING} role="status">
                        <p class={BannerTitle}>{t.scope_detail_candidate_review_jobs_unavailable_title()}</p>
                        <p>{t.scope_detail_candidate_review_jobs_unavailable_description()}</p>
                    </div>
                }
                Some(jobs) => {
                    if jobs.active.is_empty() && jobs.failed.is_empty() && jobs.completed.is_empty() {
                        <Empty
                            title={t.scope_detail_candidate_review_jobs_empty_title()}
                            description={t.scope_detail_candidate_review_jobs_empty_description()}
                        />
                    } else {
                        <SheetRows sheet={TableSheet::PLAIN} label={t.scope_detail_candidate_review_jobs_title()} head={&head}>
                            for job in jobs.active.iter().chain(&jobs.failed).chain(&jobs.completed) {
                                <JobRow t={t} id={id} job={job} manage={manage} />
                            }
                        </SheetRows>
                    }
                }
            }
            if first.is_some() || next.is_some() {
                <nav class={Actions} aria-label={p.pages_label()}>
                    if let Some(href) = &first {
                        <a class={Link} href={href}>{t.scope_detail_candidate_review_jobs_first_page()}</a>
                    }
                    if let Some(href) = &next {
                        <a class={Link} href={href} rel="next">{t.scope_detail_candidate_review_jobs_next_page()}</a>
                    }
                </nav>
            }
        </section>
    }
}

/// Why a job's candidates failed: each reason once, with how many candidates it stopped, the most common first.
fn failure_reasons(job: &ReviewJob) -> Vec<(&str, usize)> {
    let mut reasons: Vec<(&str, usize)> = Vec::new();
    for outcome in job.result.iter().flat_map(|r| &r.outcomes).filter(|o| o.status == "failed") {
        let Some(reason) = outcome.reason.as_deref().filter(|r| !r.is_empty()) else { continue };
        match reasons.iter_mut().find(|(seen, _)| *seen == reason) {
            Some((_, count)) => *count += 1,
            None => reasons.push((reason, 1)),
        }
    }
    reasons.sort_by_key(|(_, count)| std::cmp::Reverse(*count));
    reasons
}

/// A job's row: its kind and id (and why it failed, or what a cancelled one left), its status and
/// progress with Cancel while it runs, its counts, and the Catalog Items its promoted candidates
/// target.
#[component(css = ScopePage)]
fn JobRow<'a>(t: Cat, id: &'a str, job: &'a ReviewJob, manage: bool) -> impl Render {
    let kind = if job.kind == "merge-candidate-promote" {
        t.scope_detail_candidate_review_jobs_kind_promote()
    } else {
        t.scope_detail_candidate_review_jobs_kind_defer()
    };
    let progress = t
        .scope_detail_candidate_review_jobs_progress(crate::text::cat::ScopeDetailCandidateReviewJobsProgress {
            completed: job.progress.completed,
            total: job.progress.total,
        })
        .to_string();
    // A running job counts in its progress, and one that ended in its result.
    let running = job.progress.counts.as_ref().map(|c| (c.promoted, c.deferred, c.skipped_not_eligible, c.failed));
    let ended = job.result.as_ref().map(|r| (r.promoted, r.deferred, r.skipped_not_eligible, r.failed));
    let counts = running.or(ended).map(|(promoted, deferred, skipped, failed)| {
        t.scope_detail_candidate_review_jobs_counts(crate::text::cat::ScopeDetailCandidateReviewJobsCounts {
            promoted,
            deferred,
            skipped,
            failed,
        })
        .to_string()
    });
    let mut items: Vec<&str> = Vec::new();
    for outcome in job.result.iter().flat_map(|r| &r.outcomes) {
        if let Some(item) = outcome.catalog_item_id.as_deref().filter(|_| outcome.status == "promoted")
            && !items.contains(&item)
        {
            items.push(item);
        }
    }
    let reasons = failure_reasons(job);
    let failed = job.status == "failed";
    let cancelled = job.cancellation.as_ref().map(|c| {
        t.scope_detail_candidate_review_jobs_cancelled(crate::text::cat::ScopeDetailCandidateReviewJobsCancelled {
            done: c.done,
            left: c.left,
        })
        .to_string()
    });
    let open = matches!(job.status.as_str(), "queued" | "running");
    let cancel = (manage && open).then(|| url::ScopeReviewJobCancel { id, job_id: &job.job_id }.href());
    html! {
        <tr id={job_anchor(&job.job_id)} data-candidate-review-job-id={&job.job_id}>
            <td>
                <CellLabel>{t.scope_detail_candidate_review_jobs_column_job()}</CellLabel>
                <span class={(KitStack { gap: Gap::App }, gap_1(), Stack)}>
                    <span>{kind}</span>
                    <span class={Muted}>{&job.job_id}</span>
                    if failed {
                        <span class={Callout::DANGER} role="note">
                            <span class={BannerTitle}>{t.scope_detail_candidate_review_jobs_failure_title()}</span>
                            <span>
                                {job.error_message.as_deref().unwrap_or(t.scope_detail_candidate_review_jobs_failure_unknown())}
                            </span>
                        </span>
                    }
                    if let Some(text) = &cancelled {
                        <span class={Muted}>{text}</span>
                    }
                </span>
            </td>
            <td>
                <CellLabel>{t.scope_detail_candidate_review_jobs_column_status()}</CellLabel>
                <span class={(KitStack { gap: Gap::App }, gap_1(), Stack)}>
                    <TonePill text={&job.status} tone={job_tone(&job.status)} />
                    <span class={Muted}>{&progress}</span>
                    if let Some(action) = &cancel {
                        <form method="post" action={action}>
                            <button type="submit" class={outline()}>{t.scope_detail_candidate_review_jobs_cancel()}</button>
                        </form>
                    }
                </span>
            </td>
            <td>
                <CellLabel>{t.scope_detail_candidate_review_jobs_column_counts()}</CellLabel>
                match &counts {
                    Some(text) => { {text} }
                    None if failed || cancelled.is_some() => <span class={Muted}>{t.scope_detail_candidate_review_jobs_counts_unavailable()}</span>,
                    None => <span class={Muted}>{t.scope_detail_candidate_review_jobs_counts_pending()}</span>,
                }
                if !reasons.is_empty() {
                    <FoldLine title={t.scope_detail_candidate_review_jobs_failed_candidates()} open={false}>
                        <ul class={Reasons}>
                            for (reason, count) in &reasons {
                                <li>{format!("{reason} ({count})")}</li>
                            }
                        </ul>
                    </FoldLine>
                }
            </td>
            <td>
                <CellLabel>{t.scope_detail_candidate_review_jobs_column_catalog_items()}</CellLabel>
                if items.is_empty() && open {
                    <span class={Muted}>{t.scope_detail_candidate_review_jobs_catalog_items_pending()}</span>
                } else if items.is_empty() {
                    <span class={Muted}>{t.scope_detail_candidate_review_jobs_catalog_items_none()}</span>
                } else {
                    <span class={(KitStack { gap: Gap::App }, gap_1(), Stack)}>
                        for item in &items {
                            <span data-promoted-catalog-item-id={*item}>{*item}</span>
                        }
                    </span>
                }
            </td>
        </tr>
    }
}

fn review_tone(status: &str) -> Tone {
    match status {
        "accepted" | "auto-accepted" => Tone::Success,
        "pending" => Tone::Warning,
        "rejected" => Tone::Danger,
        _ => Tone::Neutral,
    }
}

/// The language editions (`CatalogIntegrationLanguageEditionsPanel`): how many are linked, and
/// each edition folded, open while it has candidates to review.
#[component(css = ScopePage)]
fn EditionsPart<'a>(t: Cat, action: &'a str, editions: &'a [Edition], manage: bool) -> impl Render {
    let linked = editions.iter().filter(|e| e.link == Link::Linked).count();
    let pending: usize = editions.iter().map(|e| e.pending.len()).sum();
    let status = t
        .scope_detail_language_editions_status(crate::text::cat::ScopeDetailLanguageEditionsStatus {
            linked,
            total: editions.len(),
        })
        .to_string();
    let stats = [
        (t.scope_detail_language_editions_stat_editions(), editions.len()),
        (t.scope_detail_language_editions_stat_linked(), linked),
        (t.scope_detail_language_editions_stat_pending(), pending),
    ];
    html! {
        <section class={Part} aria-labelledby="scope-editions">
            <div class={Head}>
                <h2 class={PartTitle {}} id="scope-editions">{t.scope_detail_language_editions_title()}</h2>
                <TonePill text={&status} tone={if pending > 0 { Tone::Warning } else { Tone::Success }} />
            </div>
            <p class={Muted}>{t.scope_detail_language_editions_description()}</p>
            <Counts items={&stats} />
            for edition in editions {
                <EditionView t={t} action={action} edition={edition} manage={manage} />
            }
        </section>
    }
}

#[component(css = ScopePage)]
fn EditionView<'a>(t: Cat, action: &'a str, edition: &'a Edition, manage: bool) -> impl Render {
    html! {
        let title = t.scope_detail_language_editions_edition_title(edition.language_code.to_uppercase()).to_string();
        let summary = if edition.canonical {
            t.scope_detail_language_editions_edition_canonical().to_owned()
        } else {
            match edition.link {
                Link::Linked => t.scope_detail_language_editions_edition_linked().to_owned(),
                Link::PendingReview => t.scope_detail_language_editions_edition_pending_review(edition.pending.len()).to_string(),
                Link::NotYetObserved => t.scope_detail_language_editions_edition_not_yet_observed().to_owned(),
            }
        };
        <Fold title={&title} note={Some(&summary)} open={edition.link == Link::PendingReview}>
            if edition.canonical {
                <p class={Muted}>{t.scope_detail_language_editions_canonical_description()}</p>
            } else if edition.pending.is_empty() && edition.accepted.is_empty() {
                <p class={Muted}>{t.scope_detail_language_editions_empty()}</p>
            } else {
                for candidate in edition.pending.iter().chain(&edition.accepted) {
                    <CandidateView t={t} action={action} candidate={candidate} manage={manage} full={false} evidence={None} />
                }
            }
        </Fold>
    }
}

/// The all-scopes alias review on the scopes list (admin-web's `CatalogIntegrationAliasReviewWorkspace`
/// in a `ProgressiveDisclosure`, closed at first): the counts, the coverage, and each candidate
/// with its commands, posted to `action`; a banner when the review could not be read. With the
/// scopes list's query (`evidence`), each candidate links to its evidence on the list.
///
/// A reviewable (pending) candidate has a box in the bulk bar's form (`form="alias-bulk"`), so the
/// bar posts the checked ones without JavaScript, and Clear selection is the form's reset. The
/// bar is always drawn while a candidate is reviewable, where admin-web shows it once one is
/// checked; with none checked the server answers the failed banner. Reject's reason is required
/// and the other buttons skip that check (`formnovalidate`); the reason comes first in the form,
/// so Enter in it rejects rather than accepting.
#[component(css = ScopePage)]
pub fn AliasReviewPart<'a>(
    t: Cat,
    p: Pilot,
    action: &'a str,
    review: Option<&'a AliasReview>,
    failed: bool,
    manage: bool,
    evidence: Option<&'a ScopeQuery>,
) -> impl Render {
    let f = AliasCommand::FIELDS;
    html! {
        match review {
            None => {
                if failed {
                    <div class={(Callout::WARNING, AllScopes)} role="status" data-alias-review="all-scopes">
                        <p class={BannerTitle}>{t.alias_review_title()}</p>
                        <p>{t.alias_review_unavailable()}</p>
                    </div>
                }
            }
            Some(review) => {
                let counts = &review.counts;
                let coverage = &review.coverage;
                let summary = t.alias_all_summary(counts.needs_review).to_string();
                let count = t.alias_review_count(counts.total).to_string();
                let metrics = [
                    (t.alias_metric_needs_review(), counts.needs_review as usize),
                    (t.alias_metric_auto_accept_eligible(), counts.auto_accept_eligible as usize),
                    (t.alias_metric_warned(), counts.warned as usize),
                    (t.alias_metric_accepted(), (counts.accepted + counts.auto_accepted) as usize),
                ];
                let covered = [
                    (t.alias_coverage_accepted_english(), coverage.cards_with_accepted_english_alias as usize),
                    (t.alias_coverage_species_only(), coverage.cards_with_only_species_aliases as usize),
                    (t.alias_coverage_cards_needing_review(), coverage.cards_needing_review as usize),
                    (t.alias_coverage_references_needing_review(), coverage.expansions_and_series_needing_review as usize),
                ];
                // The coverage is built from the candidates' targets, so no candidates means none.
                let status = if counts.needs_review > 0 { Tone::Warning } else { Tone::Success };
                <div class={AllScopes} data-alias-review="all-scopes">
                    <Fold title={t.alias_all_title()} note={Some(&summary)} open={false}>
                        <p class={Muted}>{t.alias_all_description()}</p>
                        <div class={Head}>
                            <h2 class={PartTitle {}}>{t.alias_review_title()}</h2>
                            <TonePill text={&count} tone={status} />
                        </div>
                        <p class={Muted}>{t.alias_review_description()}</p>
                        <Counts items={&metrics} />
                        <h3 class={SubTitle {}}>{t.alias_coverage_title()}</h3>
                        <p class={Muted}>{t.alias_coverage_description()}</p>
                        if counts.total > 0 {
                            <Counts items={&covered} />
                        } else {
                            <p class={Muted}>{t.alias_coverage_empty()}</p>
                        }
                        if review.candidates.iter().any(|c| c.reviewable) {
                            <form
                                id={ALIAS_BULK}
                                class={BulkBar}
                                method="post"
                                action={action}
                                aria-label={p.bulk_label()}
                                data-alias-review-bulk-actions
                            >
                                <div class={(ReasonForm, BulkReject)}>
                                    <label class={Field}>
                                        <span class={Label}>{t.alias_bulk_reason()}</span>
                                        <input type="text" name={f.reason} required disabled={!manage}>
                                    </label>
                                    <button
                                        type="submit"
                                        class={small::outline()}
                                        name={f.intent}
                                        value="alias.reject"
                                        disabled={!manage}
                                    >
                                        {t.alias_action_reject()}
                                    </button>
                                </div>
                                <div class={Actions}>
                                    <button
                                        type="submit"
                                        class={small::outline()}
                                        name={f.intent}
                                        value="alias.accept"
                                        formnovalidate
                                        disabled={!manage}
                                    >
                                        {t.alias_action_accept()}
                                    </button>
                                    if review.candidates.iter().any(|c| c.reviewable && c.auto_accept.eligible) {
                                        <button
                                            type="submit"
                                            class={small::outline()}
                                            name={f.intent}
                                            value={ACCEPT_ELIGIBLE}
                                            formnovalidate
                                            disabled={!manage}
                                        >
                                            {t.alias_action_auto_accept()}
                                        </button>
                                    }
                                    <button
                                        type="submit"
                                        class={small::outline()}
                                        name={f.intent}
                                        value="alias.defer"
                                        formnovalidate
                                        disabled={!manage}
                                    >
                                        {t.alias_action_defer()}
                                    </button>
                                    <button type="reset" class={small::outline()}>{t.alias_selection_clear()}</button>
                                </div>
                            </form>
                        }
                        if review.candidates.is_empty() {
                            <Empty title={t.alias_empty_title()} description={t.alias_empty_description()} />
                        } else {
                            for candidate in &review.candidates {
                                if candidate.reviewable {
                                    <div class={Picked}>
                                        <input
                                            type="checkbox"
                                            class={PickBox}
                                            name={f.picked}
                                            value={&candidate.alias_hash}
                                            form={ALIAS_BULK}
                                            aria-label={&p.bulk_select_row(&candidate.proposed_alias).to_string()}
                                            disabled={!manage}
                                        >
                                        <CandidateView
                                            t={t}
                                            action={action}
                                            candidate={candidate}
                                            manage={manage}
                                            full={true}
                                            evidence={evidence}
                                        />
                                    </div>
                                } else {
                                    <CandidateView
                                        t={t}
                                        action={action}
                                        candidate={candidate}
                                        manage={manage}
                                        full={true}
                                        evidence={evidence}
                                    />
                                }
                            }
                        }
                    </Fold>
                </div>
            }
        }
    }
}

/// A candidate: the alias, its native name, its status and confidence, why a pending one did not
/// auto-accept, and its commands (off for a viewer who may not write, as admin-web's are). `full`
/// adds what the all-scopes review's table shows: its type, warnings, source and evidence. With the
/// scopes list's query (`evidence`), its commands follow a link to its audit timeline on the list
/// (admin-web's `CatalogEntityEvidenceLink`).
#[component(css = ScopePage)]
pub fn CandidateView<'a>(
    t: Cat,
    action: &'a str,
    candidate: &'a AliasCandidate,
    manage: bool,
    full: bool,
    evidence: Option<&'a ScopeQuery>,
) -> impl Render {
    let audit = evidence.map(|query| {
        let (kind, id) = candidate.evidence_target();
        let to = Scopes { query: query.with_evidence(evidence_ref(kind, id, None)), notice: Default::default() };
        (to.href().to_string(), format!("{}: {id}", t.wb_audit_title()))
    });
    let native = t.scope_detail_language_editions_candidate_native(&candidate.native_printed_name).to_string();
    let source = format!("{} · {}", candidate.provider_key, candidate.source_category);
    let evidence = t.alias_evidence_title(&candidate.proposed_alias).to_string();
    let f = AliasCommand::FIELDS;
    html! {
        <div class={Candidate} data-language-edition-candidate={&candidate.alias_hash}>
            <div class={Head}>
                <span class={(KitStack { gap: Gap::App }, gap_1(), Stack)}>
                    <strong>{&candidate.proposed_alias}</strong>
                    <span class={Muted}>{&native}</span>
                    if full && !candidate.provider_key.is_empty() {
                        <span class={Muted}>{&source}</span>
                    }
                </span>
                <span class={Pills}>
                    <TonePill text={&candidate.review_status} tone={review_tone(&candidate.review_status)} />
                    <TonePill text={&candidate.confidence} tone={Tone::Neutral} />
                    if full && !candidate.alias_type.is_empty() {
                        <TonePill text={&candidate.alias_type} tone={Tone::Neutral} />
                    }
                    if full && candidate.auto_accept.eligible {
                        <TonePill text={t.alias_action_auto_accept()} tone={Tone::Info} />
                    }
                    if full {
                        for warning in &candidate.warnings {
                            <TonePill text={warning_label(t, warning)} tone={Tone::Warning} />
                        }
                    }
                </span>
            </div>
            if full && !candidate.evidence.is_empty() {
                <FoldLine title={t.alias_evidence_trigger()} open={false}>
                    <p class={Muted}>{&evidence}</p>
                    <dl class={Evidence}>
                        for line in &candidate.evidence {
                            <div>
                                <dt>{&line.label}</dt>
                                <dd>{&line.value}</dd>
                            </div>
                        }
                    </dl>
                </FoldLine>
            }
            if candidate.review_status == "pending" {
                <div class={Reasons}>
                    <p class={Label}>{t.scope_detail_language_editions_candidate_auto_accept()}</p>
                    if candidate.auto_accept.reasons.is_empty() {
                        <p class={Muted}>{t.scope_detail_language_editions_candidate_no_auto_accept_reasons()}</p>
                    } else {
                        <ul>
                            for reason in &candidate.auto_accept.reasons {
                                <li>{reason}</li>
                            }
                        </ul>
                    }
                </div>
            }
            <div class={Actions}>
                if let Some((href, label)) = &audit {
                    <a class={Muted} href={href} data-alias-evidence>{label}</a>
                }
                for intent in &candidate.available_actions {
                    match intent.as_str() {
                        "alias.reject" | "alias.revoke" => {
                            <form
                                method="post"
                                action={action}
                                class={ReasonForm}
                                data-language-edition-command={intent.as_str()}
                            >
                                <input type="hidden" name={f.intent} value={intent.as_str()}>
                                <input type="hidden" name={f.alias_hashes} value={&candidate.alias_hash}>
                                <label class={Field}>
                                    <span class={Label}>{t.scope_detail_language_editions_candidate_reason()}</span>
                                    <input type="text" name={f.reason} required disabled={!manage}>
                                </label>
                                <button type="submit" class={small::outline()} disabled={!manage}>
                                    {alias_label(t, intent)}
                                </button>
                            </form>
                        }
                        "alias.accept" | "alias.defer" => {
                            <form method="post" action={action} data-language-edition-command={intent.as_str()}>
                                <input type="hidden" name={f.intent} value={intent.as_str()}>
                                <input type="hidden" name={f.alias_hashes} value={&candidate.alias_hash}>
                                <button type="submit" class={small::outline()} disabled={!manage}>
                                    {alias_label(t, intent)}
                                </button>
                            </form>
                        }
                        _ => {}
                    }
                }
            </div>
        </div>
    }
}

/// The all-scopes review's bulk bar, which the candidates' boxes join.
const ALIAS_BULK: &str = "alias-bulk";

/// A candidate's warning (`CatalogAliasReviewWarningKey`); one the pilot does not know is its key.
fn warning_label(t: Cat, warning: &str) -> &str {
    match warning {
        "generated-translation" => t.alias_warning_generated_translation(),
        "low-confidence-evidence" => t.alias_warning_low_confidence(),
        "never-official-source" => t.alias_warning_never_official(),
        "indonesian-id-not-english" => t.alias_warning_indonesian_id(),
        other => other,
    }
}

fn alias_label(t: Cat, intent: &str) -> &'static str {
    match intent {
        "alias.accept" => t.alias_action_accept(),
        "alias.reject" => t.alias_action_reject(),
        "alias.defer" => t.alias_action_defer(),
        _ => t.alias_action_revoke(),
    }
}

// Catalog > Scope Coverage's parts (views/coverage.rs), which share this stylesheet.

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum InboxTone {
    Success,
    Warning,
}

/// The title, what the inbox is for, and how much waits.
#[component(css = ScopePage)]
pub fn InboxHeader<'a>(t: Cat, summary: &'a str, tone: InboxTone) -> impl Render {
    let tone = if tone == InboxTone::Warning { Callout::WARNING } else { Callout::SUCCESS };
    html! {
        <h1 class={(PageTitle {}, Apart)}>{t.inbox_unmapped_scope_inbox()}</h1>
        <p class={Lead}>{t.inbox_description()}</p>
        <div class={(tone, CalloutApart {})} role="status">
            <p class={BannerTitle}>{t.inbox_summary_title()}</p>
            <p>{summary}</p>
        </div>
    }
}

/// A scope's row; Review opens its coverage page.
#[component(css = ScopePage)]
pub fn InboxRow<'a>(t: Cat, group: &'a crate::catalog::coverage::Group) -> impl Render {
    let review = crate::catalog::coverage::url::CoveragePage { id: &group.scope_record_id, at: Default::default() }.href();
    let pending = t
        .inbox_pending_count(crate::text::cat::InboxPendingCount {
            total: group.counts.total,
            high_confidence: group.counts.high_confidence,
        })
        .to_string();
    let (status, tone) = if group.is_draft_canonical_record {
        (t.inbox_new_canonical_record(), Tone::Warning)
    } else {
        (t.inbox_existing_record(), Tone::Neutral)
    };
    html! {
        <tr>
            <td>
                <CellLabel>{t.inbox_scope()}</CellLabel>
                <strong>{&group.scope_name}</strong>
            </td>
            <td>
                <CellLabel>{t.inbox_product_domain()}</CellLabel>
                {&group.product_domain}
            </td>
            <td>
                <CellLabel>{t.inbox_scope_kind()}</CellLabel>
                {&group.scope_kind}
            </td>
            <td>
                <CellLabel>{t.inbox_official_code()}</CellLabel>
                {group.official_set_code.as_deref().unwrap_or("\u{2014}")}
            </td>
            <td>
                <CellLabel>{t.inbox_status()}</CellLabel>
                <TonePill text={status} tone={tone} />
            </td>
            <td>
                <CellLabel>{t.inbox_pending_proposals()}</CellLabel>
                {&pending}
            </td>
            <td><a class={Link} href={&review}>{t.inbox_review()}</a></td>
        </tr>
    }
}

/// A refused write's message.
#[component(css = ScopePage)]
pub fn Refused<'a>(p: Pilot, message: &'a str) -> impl Render {
    html! {
        <div class={(Callout::DANGER, CalloutApart {})} role="alert">
            <p class={BannerTitle}>{p.scope_refused()}</p>
            <p>{message}</p>
        </div>
    }
}

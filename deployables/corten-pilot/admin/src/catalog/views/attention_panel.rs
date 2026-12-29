//! The Catalog attention queue (admin-web's `CatalogAttentionQueuePanel`): the count, the four
//! metrics, how much of each kind the window shows with its page links, and a row per item with its
//! one-click commands and its Review, which opens the item's sheet (drawn by the server:
//! `AttentionSheet`). Counts are each kind's whole cohort, "at least" when a source could not be
//! fully checked; only a complete zero is the empty state. A row's Review is a submit button of one
//! shared form, so each row carries only its item's key. On a phone the rows stack, each cell under
//! its heading.
use corten::{
    prelude::*,
    view::{AttrValue, Id},
};
use platform::callout::{Callout, CalloutApart, CalloutBeside};
use platform::{
    glyphs,
    heading::PartTitle,
    ui::{
        button::{Button, ButtonSize, ButtonVariant},
        icon::Icon,
        motion::{Effect, Motion},
    },
};

use super::{
    CatalogDialog, Empty, KeyValues, Tone, TonePill, ids,
    integrations_page::{state_label, when},
};
use crate::{
    catalog::{
        api::{AttentionItem, AttentionKind, AttentionQueue, KindCoverage, Resolution, ResolutionMode, Severity, TotalKind},
        attention::{AliasDone, Params, ParkInput, Parked, RestoreInput, shown, url as at},
        scopes::url::{AttentionDone, ScopeQuery, Scopes},
    },
    text::{Cat, Pilot},
    views::{Draft, link_to, small},
};

fn severity(t: Cat, severity: Severity) -> (&'static str, Tone) {
    match severity {
        Severity::Critical => (t.attention_severity_critical(), Tone::Danger),
        Severity::Warning => (t.attention_severity_warning(), Tone::Warning),
        Severity::Info => (t.attention_severity_info(), Tone::Info),
    }
}

fn kind(t: Cat, kind: AttentionKind) -> &'static str {
    match kind {
        AttentionKind::UnmappedScope => t.attention_kind_unmapped_scope(),
        AttentionKind::MergeConflict => t.attention_kind_merge_conflict(),
        AttentionKind::ProviderHealth => t.attention_kind_provider_health(),
        AttentionKind::ImportJob => t.attention_kind_import_job(),
        AttentionKind::AliasCandidate => t.attention_kind_alias_candidate(),
        AttentionKind::StaleScopeSync => t.attention_kind_stale_scope_sync(),
        AttentionKind::MissingRequiredField => t.attention_kind_missing_required_field(),
    }
}

/// The hidden fields that keep the list's filters on a form the panel posts or opens.
#[component(css = AttentionPanel)]
fn Kept<'a>(query: &'a ScopeQuery) -> impl Render {
    let kept = query.kept();
    html! {
        for (name, value) in &kept {
            <input type="hidden" name={*name} value={value.as_str()}>
        }
    }
}

/// The queue, or the banner that says it could not be read.
#[component(css)]
pub fn AttentionPanel<'a>(t: Cat, query: &'a ScopeQuery, queue: Option<&'a AttentionQueue>, manage: bool) -> impl Render {
    html! {
        match queue {
            None => {
                <div class={(Callout::WARNING, CalloutApart {})} role="status">
                    <p class={BannerTitle}>{t.attention_unavailable_title()}</p>
                    <p>{t.attention_unavailable_description()}</p>
                </div>
            }
            Some(queue) => {
                let (c, basis) = (&queue.counts, &queue.count_basis);
                let tone = if queue.empty {
                    Tone::Success
                } else if queue.incomplete_zero() {
                    Tone::Warning
                } else if c.by_severity.critical > 0 {
                    Tone::Danger
                } else if c.by_severity.warning > 0 {
                    Tone::Warning
                } else {
                    Tone::Info
                };
                // Grouped as admin-web's `formatCount` writes it: an integer argument is its digits.
                let count = match basis.total {
                    TotalKind::LowerBound => t.attention_status_count_at_least(t.number(c.total)).to_string(),
                    TotalKind::Exact => t.attention_status_count(t.number(c.total)).to_string(),
                };
                let critical = count_value(t, c.by_severity.critical, basis.by_severity.critical);
                let warning = count_value(t, c.by_severity.warning, basis.by_severity.warning);
                let info = count_value(t, c.by_severity.info, basis.by_severity.info);
                let as_of = t.attention_metric_freshness_value(&when(t, &queue.generated_at)).to_string();
                let review = at::AttentionReview::default().href();
                let head = [t.attention_table_item(), t.attention_table_scope(), t.attention_table_actions()];
                <section
                    class={(Panel, Motion {effect: Effect::Controls})}
                    aria-labelledby="attention-title"
                    data-attention-queue
                >
                    <header class={Head}>
                        <div>
                            <h2 class={(PartTitle {}, Title)} id="attention-title">
                                <Icon glyph={glyphs::BELL} />
                                {t.attention_title()}
                            </h2>
                            <p class={Description}>{t.attention_description()}</p>
                        </div>
                        <TonePill text={&count} tone={tone} />
                    </header>
                    <dl class={Metrics}>
                        <Metric
                            label={t.attention_metric_critical()}
                            value={&critical}
                            trend={t.attention_metric_critical_trend()}
                        />
                        <Metric
                            label={t.attention_metric_warning()}
                            value={&warning}
                            trend={t.attention_metric_warning_trend()}
                        />
                        <Metric label={t.attention_metric_info()} value={&info} trend={t.attention_metric_info_trend()} />
                        <Metric
                            label={t.attention_metric_freshness()}
                            value={&as_of}
                            trend={t.attention_metric_freshness_trend()}
                        />
                    </dl>
                    if queue.empty {
                        <Empty title={t.attention_empty_title()} description={t.attention_empty_description()} />
                    } else if queue.incomplete_zero() {
                        <div data-attention-incomplete>
                            <Empty
                                title={t.attention_coverage_import_jobs_incomplete()}
                                description={t.attention_incomplete_description()}
                            />
                        </div>
                    } else if queue.items.is_empty() {
                        <AttentionCoverage t={t} query={query} queue={queue} />
                        <Empty title={t.attention_page_empty_title()} description={t.attention_page_empty_description()} />
                    } else {
                        <AttentionCoverage t={t} query={query} queue={queue} />
                        <form id={ids::ATTENTION_OPEN} method="get" action={&review} data-patch>
                            <Kept query={query} />
                        </form>
                        <div class={Scroll}>
                            <table class={Table}>
                                <caption class={Caption}>{t.attention_title()}</caption>
                                <thead>
                                    <tr>
                                        for heading in &head {
                                            <th scope="col">{*heading}</th>
                                        }
                                    </tr>
                                </thead>
                                <tbody>
                                    for (index, item) in queue.items.iter().enumerate() {
                                        <AttentionRow t={t} query={query} item={item} manage={manage} index={index} />
                                    }
                                </tbody>
                            </table>
                        </div>
                    }
                </section>
            }
        }
    }
}

/// A count, "At least" it when its kind could not be fully checked (`countValue`).
fn count_value(t: Cat, count: u64, basis: TotalKind) -> String {
    match basis {
        TotalKind::LowerBound => t.attention_count_at_least(t.number(count)).to_string(),
        TotalKind::Exact => t.number(count).to_string(),
    }
}

/// The list showing the queue's window `kind` at `offset`, with its filters and page.
fn page_href(query: &ScopeQuery, kind: Option<AttentionKind>, offset: u64) -> String {
    Scopes { query: query.with_attention(kind, offset), notice: Default::default() }.href()
}

/// How much of each kind the window shows, with its page links (`AttentionQueueCoverage`). A kind
/// with nothing counted is left out unless it is the one paged or could not be fully checked.
#[component(css = AttentionPanel)]
fn AttentionCoverage<'a>(t: Cat, query: &'a ScopeQuery, queue: &'a AttentionQueue) -> impl Render {
    let paged = queue.window.kind;
    let kinds: Vec<(AttentionKind, &KindCoverage)> = queue
        .coverage
        .kinds()
        .filter(|(k, c)| c.total > 0 || c.total_kind == TotalKind::LowerBound || paged == Some(*k))
        .collect();
    let all = page_href(query, None, 0);
    html! {
        <div class={Coverage} data-attention-coverage>
            <dl class={CoverageList}>
                for (k, coverage) in &kinds {
                    <div class={CoverageKind}>
                        <dt>{kind(t, *k)}</dt>
                        <dd><KindLine t={t} query={query} k={*k} coverage={coverage} /></dd>
                    </div>
                }
            </dl>
            if paged.is_some() {
                <p class={CoverageLinks}>
                    <a
                        class={Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm }}
                        href={&all}
                        data-attention-page="summary"
                    >
                        {t.attention_page_all_kinds()}
                    </a>
                </p>
            }
        </div>
    }
}

/// One kind's line (`AttentionKindCoverage`): what the window shows of it, whether it could not be
/// fully checked, and its previous and next pages. A kind the window does not show (another kind is
/// paged) has a Show link that opens it.
#[component(css = AttentionPanel)]
fn KindLine<'a>(t: Cat, query: &'a ScopeQuery, k: AttentionKind, coverage: &'a KindCoverage) -> impl Render {
    let lower = coverage.total_kind == TotalKind::LowerBound;
    let total = if lower {
        t.attention_coverage_total_at_least(t.number(coverage.total)).to_string()
    } else {
        t.number(coverage.total).to_string()
    };
    let label = if coverage.returned == 0 {
        (coverage.total > 0 || !lower).then(|| t.attention_coverage_none_shown(total.as_str()).to_string())
    } else if coverage.offset == 0 {
        let returned = t.number(coverage.returned).to_string();
        Some(
            t.attention_coverage_showing(crate::text::cat::AttentionCoverageShowing { returned: &returned, total: &total })
                .to_string(),
        )
    } else {
        let from = t.number(coverage.offset + 1).to_string();
        let to = t.number(coverage.offset + coverage.returned).to_string();
        Some(
            t.attention_coverage_showing_range(crate::text::cat::AttentionCoverageShowingRange {
                from: &from,
                to: &to,
                total: &total,
            })
            .to_string(),
        )
    };
    let previous = (coverage.limit > 0 && coverage.offset > 0)
        .then(|| page_href(query, Some(k), coverage.offset.saturating_sub(coverage.limit)));
    let next = coverage.next_offset.map(|offset| page_href(query, Some(k), offset));
    // A zero-length window belongs to a kind another page is not showing; its link opens that kind.
    let opens = coverage.limit == 0;
    let link = Button { variant: ButtonVariant::Outline, size: ButtonSize::Sm };
    html! {
        <span class={KindRow} data-attention-coverage-kind={k.as_str()}>
            if let Some(label) = &label {
                <span>{label}</span>
            }
            if lower {
                <span class={Muted} data-attention-incomplete>{t.attention_coverage_import_jobs_incomplete()}</span>
            }
            if let Some(previous) = &previous {
                <a class={link} href={previous} data-attention-page="previous">{t.attention_page_previous()}</a>
            }
            if let Some(next) = &next {
                <a class={link} href={next} data-attention-page={if opens { "show" } else { "next" }}>
                    {if opens { t.attention_page_show() } else { t.attention_page_next() }}
                </a>
            }
        </span>
    }
}

#[component(css = AttentionPanel)]
fn Metric<'a>(label: &'a str, value: &'a str, trend: &'a str) -> impl Render {
    html! {
        <div class={Metric}>
            <dt>{label}</dt>
            <dd class={Value}>{value}</dd>
            <dd class={Trend}>{trend}</dd>
        </div>
    }
}

/// An item: its title, detail and badges; its provider and unit; its commands and Review.
#[component(css = AttentionPanel)]
fn AttentionRow<'a>(t: Cat, query: &'a ScopeQuery, item: &'a AttentionItem, manage: bool, index: usize) -> impl Render {
    let (title, detail, none) = (Params::title(item), Params::detail(t, item), Params::none());
    let (severity, tone) = severity(t, item.severity);
    let description = format!("catalog-attention-{index}");
    let priority = match item.severity {
        Severity::Critical => "critical",
        Severity::Warning => "warning",
        Severity::Info => "info",
    };
    let commands: Vec<&Resolution> = std::iter::once(&item.resolution)
        .filter(|r| r.mode == ResolutionMode::Command)
        .chain(&item.secondary_resolutions)
        .collect();
    let missing = commands.iter().any(|r| r.unavailable);
    html! {
        <tr data-priority={priority}>
            <td>
                <div class={Item}>
                    <strong class={ItemTitle} id={&description}>{shown(t, &item.title_key, &title)}</strong>
                    <span class={Muted}>{shown(t, &item.detail_key, &detail)}</span>
                    <span class={Badges}>
                        <TonePill text={severity} tone={tone} />
                        <TonePill text={kind(t, item.kind)} tone={Tone::Neutral} />
                    </span>
                    if missing {
                        <span class={Missing} data-attention-missing>{t.attention_resolution_unavailable()}</span>
                    }
                </div>
            </td>
            <td data-label={t.attention_table_scope()}>
                <span class={Scope}>
                    <span>{item.provider_key.as_deref().unwrap_or(t.attention_scope_platform())}</span>
                    if let Some(unit) = &item.unit_key {
                        <span class={Muted}>{unit}</span>
                    }
                </span>
            </td>
            <td data-label={t.attention_table_actions()}>
                <div class={Actions}>
                    <button
                        type="submit"
                        class={small::outline()}
                        aria-describedby={&description}
                        form={ids::ATTENTION_OPEN}
                        name="item"
                        value={&item.item_key}
                    >
                        if item.resolution.mode == ResolutionMode::Command {
                            {t.wb_evidence()}
                        } else {
                            {shown(t, &item.resolution.label_key, &none)}
                        }
                    </button>
                    for resolution in commands {
                        <CommandButton t={t} query={query} resolution={resolution} manage={manage} />
                    }
                </div>
            </td>
        </tr>
    }
}

/// A one-click resolution (an alias candidate's Accept or Reject): its fields, and the reason a
/// reject needs (the button's label, as admin-web sends it). Any other intent is not offered, and
/// one whose target the API says is missing is drawn disabled (its row says why).
#[component(css = AttentionPanel)]
fn CommandButton<'a>(t: Cat, query: &'a ScopeQuery, resolution: &'a Resolution, manage: bool) -> impl Render {
    let action = match resolution.intent.as_str() {
        "alias.accept" => Some(at::AliasAccept { query: query.clone() }.href()),
        "alias.reject" => Some(at::AliasReject { query: query.clone() }.href()),
        _ => None,
    };
    let none = Params::none();
    let label = shown(t, &resolution.label_key, &none).to_string();
    let hashes = resolution.fields.get("aliasHashes").map(String::as_str).unwrap_or("");
    html! {
        if let Some(action) = &action {
            <form method="post" action={action} data-patch>
                <input type="hidden" name="alias_hashes" value={hashes}>
                if resolution.requires_reason {
                    <input type="hidden" name="reason" value={&label}>
                }
                <button type="submit" class={small::outline()} disabled={!manage || resolution.unavailable}>{&label}</button>
            </form>
        }
    }
}

/// An item's sheet (admin-web's `AttentionItemDrawer`): its evidence, the page that resolves it
/// (the pilot's when it serves it, admin-web's otherwise), and the two park forms. Drawn open when the server is asked for it; the empty
/// dialog when the item is not in the queue (any more).
#[component(css = AttentionPanel)]
pub fn AttentionSheet<'a>(
    t: Cat,
    p: Pilot,
    req: &'a Req,
    query: &'a ScopeQuery,
    item: Option<&'a AttentionItem>,
    parked: Option<&'a Parked>,
    manage: bool,
) -> impl Patch {
    html! {
        match item {
            None => <dialog id={ids::ATTENTION_DIALOG}></dialog>,
            Some(item) => {
                let params = Params::title(item);
                let title = shown(t, &item.title_key, &params).to_string();
                let evidence = evidence(t, item);
                let destination = item.resolution.href.as_deref().and_then(|href| link_to(req, href));
                // A command with its target resolves in its row, so its sheet names no page and says
                // nothing is missing.
                let missing = item.resolution.unavailable || item.resolution.mode == ResolutionMode::Drawer;
                let blank = || Draft::new(ParkInput::of(item));
                let dismiss = match parked {
                    Some(Parked::Dismiss(draft)) => draft.clone(),
                    _ => blank(),
                };
                let defer = match parked {
                    Some(Parked::Defer(draft)) => draft.clone(),
                    _ => blank(),
                };
                <CatalogDialog
                    p={p}
                    id={ids::ATTENTION_DIALOG}
                    title={&title}
                    description={Some(t.attention_drawer_description())}
                    open
                    close={t.attention_drawer_close()}
                >
                    <div class={(Sheet, Motion {effect: Effect::Controls})}>
                        <KeyValues items={&evidence} />
                        match &destination {
                            Some(href) => <a class={Link} href={href} data-attention-destination>{t.attention_action_open_destination()}</a>,
                            None if missing => <p class={Muted}>{t.attention_resolution_unavailable()}</p>,
                            None => {}
                        }
                        <ParkForm
                            id={ids::ATTENTION_DISMISS}
                            action={&at::AttentionDismiss { query: query.clone() }.href()}
                            reason={t.attention_park_dismiss_reason()}
                            submit={t.attention_action_dismiss()}
                            form={&dismiss}
                            manage={manage}
                        />
                        <ParkForm
                            id={ids::ATTENTION_DEFER}
                            action={&at::AttentionDefer { query: query.clone() }.href()}
                            reason={t.attention_park_defer_reason()}
                            submit={t.attention_action_defer()}
                            form={&defer}
                            manage={manage}
                        />
                    </div>
                </CatalogDialog>
            }
        }
    }
}

/// An item's evidence in its sheet: its kind, severity and age, where it is, and its fields.
fn evidence(t: Cat, item: &AttentionItem) -> Vec<(&str, String)> {
    let (severity, _) = severity(t, item.severity);
    let mut evidence: Vec<(&str, String)> = vec![
        (t.attention_drawer_kind(), kind(t, item.kind).to_owned()),
        (t.attention_drawer_severity(), severity.to_owned()),
        (t.attention_drawer_observed_at(), when(t, &item.observed_at)),
    ];
    if let Some(provider) = &item.provider_key {
        evidence.push((t.attention_drawer_provider(), provider.clone()));
    }
    if let Some(unit) = &item.unit_key {
        evidence.push((t.attention_drawer_unit(), unit.clone()));
    }
    // The provider and the unit are said above; a field without a value says so.
    let fields = item.resolution.fields.iter().filter(|(k, v)| match k.as_str() {
        "providerKey" => !v.is_empty() && item.provider_key.is_none(),
        "unitKey" => !v.is_empty() && item.unit_key.is_none(),
        _ => true,
    });
    evidence.extend(fields.map(|(k, v)| {
        let value = match k.as_str() {
            _ if v.is_empty() => t.attention_drawer_field_none().to_owned(),
            "targetKind" => state_label(v),
            _ => v.clone(),
        };
        (field_label(t, k), value)
    }));
    evidence
}

/// A resolution field's name, or its key for one the page does not know.
fn field_label(t: Cat, key: &str) -> &str {
    match key {
        "aliasHashes" => t.attention_drawer_field_alias_hashes(),
        "targetKind" => t.attention_drawer_field_target_kind(),
        "targetId" => t.attention_drawer_field_target_id(),
        "targetKey" => t.attention_drawer_field_target_key(),
        "scopeRecordId" => t.attention_drawer_field_scope_record_id(),
        "mappingId" => t.attention_drawer_field_mapping_id(),
        "candidateId" => t.attention_drawer_field_candidate_id(),
        "jobId" => t.attention_drawer_field_job_id(),
        "fieldId" => t.attention_drawer_field_field_id(),
        "blueprintId" => t.attention_drawer_field_blueprint_id(),
        "setId" => t.attention_drawer_field_set_id(),
        "providerKey" => t.attention_drawer_provider(),
        "unitKey" => t.attention_drawer_unit(),
        other => other,
    }
}

/// A park form: the item, its kind, and the reason the operator gives, asked for in `reason`'s
/// words (the sheet has two of these).
#[component(css = AttentionPanel)]
pub fn ParkForm<'a, I: Id + AttrValue + Copy>(
    id: I,
    action: &'a str,
    reason: &'a str,
    submit: &'a str,
    form: &'a Draft<ParkInput>,
    manage: bool,
) -> impl Patch {
    let f = ParkInput::FIELDS;
    let (i, e) = (&form.input, form.errors.within(id));
    html! {
        <form class={Park} id={id} method="post" action={action} data-patch>
            {form.errors.form_message()}
            <input type="hidden" name={f.item_key} value={&i.item_key}>
            <input type="hidden" name={f.kind} value={&i.kind}>
            <div class={Reason}>
                <label class={Reason}>
                    <span class={Label}>{reason}</span>
                    <input type="text" name={f.reason} value={&i.reason} required disabled={!manage} {..e.aria(f.reason)}>
                </label>
                {e.message(f.reason)}
            </div>
            <button type="submit" class={small::primary()} disabled={!manage}>{submit}</button>
        </form>
    }
}

/// The park form that came back, refused: drawn in place of the one posted.
pub fn park_form<'a>(t: Cat, query: &'a ScopeQuery, parked: &'a Parked, manage: bool) -> impl Patch + 'a {
    html! {
        match parked {
            Parked::Dismiss(draft) => {
                <ParkForm
                    id={ids::ATTENTION_DISMISS}
                    action={&at::AttentionDismiss { query: query.clone() }.href()}
                    reason={t.attention_park_dismiss_reason()}
                    submit={t.attention_action_dismiss()}
                    form={draft}
                    manage={manage}
                />
            }
            Parked::Defer(draft) => {
                <ParkForm
                    id={ids::ATTENTION_DEFER}
                    action={&at::AttentionDefer { query: query.clone() }.href()}
                    reason={t.attention_park_defer_reason()}
                    submit={t.attention_action_defer()}
                    form={draft}
                    manage={manage}
                />
            }
        }
    }
}

/// admin-web's command banner, after a queue command: queued (with Restore, after a park), what an
/// alias command did, or failed.
#[component(css = AttentionPanel)]
pub fn AttentionBanner<'a>(
    t: Cat,
    query: &'a ScopeQuery,
    done: AttentionDone,
    parked: Option<&'a str>,
    manage: bool,
) -> impl Render {
    let f = RestoreInput::FIELDS;
    let restore = at::AttentionRestore { query: query.clone() }.href();
    html! {
        match done {
            AttentionDone::Queued => {
                <div class={(Callout::SUCCESS, CalloutApart {}, CalloutBeside {}, Banner)} role="status">
                    <div>
                        <p class={BannerTitle}>{t.feedback_queued_title()}</p>
                        <p>{t.feedback_queued_description()}</p>
                    </div>
                    if let Some(key) = parked {
                        <form method="post" action={&restore} data-patch>
                            <input type="hidden" name={f.item_key} value={key}>
                            <button type="submit" class={small::primary()} disabled={!manage}>
                                {t.attention_action_restore()}
                            </button>
                        </form>
                    }
                </div>
            }
            AttentionDone::AliasAccepted
            | AttentionDone::AliasRejected
            | AttentionDone::AliasRevoked
            | AttentionDone::AliasDeferred => {
                let alias = match done {
                    AttentionDone::AliasAccepted => AliasDone::Accepted,
                    AttentionDone::AliasRejected => AliasDone::Rejected,
                    AttentionDone::AliasRevoked => AliasDone::Revoked,
                    _ => AliasDone::Deferred,
                };
                <div class={(Callout::SUCCESS, CalloutApart {}, CalloutBeside {}, Banner)} role="status">
                    <div>
                        <p class={BannerTitle}>{alias.title(t)}</p>
                        <p>{alias.description(t)}</p>
                    </div>
                </div>
            }
            AttentionDone::Failed => {
                <div class={(Callout::WARNING, CalloutApart {})} role="alert">
                    <div>
                        <p class={BannerTitle}>{t.feedback_error_title()}</p>
                        <p>{t.feedback_failed()}</p>
                    </div>
                </div>
            }
        }
    }
}

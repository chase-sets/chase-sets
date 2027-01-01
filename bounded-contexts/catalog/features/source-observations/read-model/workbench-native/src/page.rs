//! What every surface is made from (`primary-workbench-core-read-model.ts`): the selection, and what
//! keeps an operator from acting on it.

use serde_json::{Value, json};

use crate::{
    context::Context,
    jobs::{self, LISTED_AT_MOST, Selected},
    observations::Page,
    review::{Acting, Previewed, Review},
    scope::Row,
    selected,
    selection::{self, Input, NoUnit, Selection},
    support::{self, Names, list, text},
    truthy,
};

pub struct Core<'a> {
    pub selection: Selection<'a>,
    pub(crate) stops: Vec<&'a Value>,
    pub(crate) blockers: Names,
    pub(crate) transport: Vec<String>,
    pub jobs: Vec<Value>,
    pub(crate) review: Review,
}

impl<'a> Core<'a> {
    /// Of a page that lists no observations.
    pub fn of(input: &Input<'a>) -> Result<Self, NoUnit> {
        Self::with(input, |_| Page::none())
    }

    /// Of a page with these observations, as they are told of the selection.
    pub(crate) fn with(
        input: &Input<'a>,
        page: impl FnOnce(&Context) -> Page,
    ) -> Result<Self, NoUnit> {
        let selection = selection::select(input)?;
        let page = page(&selection.context);
        let provider_key = selection.context.provider_key.as_deref();
        let unit_key = selection.context.unit_key.as_deref();
        let stops =
            support::selection_stops(input.overview, provider_key, unit_key, input.profiles);
        let transport = support::transport(input.overview, provider_key);
        let blockers = blockers(input, provider_key, selection.active, &stops, &transport);
        let context = &selection.context;
        let jobs = jobs::rows(input.overview, context, input.scopes, Some(LISTED_AT_MOST));
        let wanted = truthy(&context.provider_key);
        let rows = input.scopes.iter();
        let rows: Vec<&Row> = rows
            .filter(|row| wanted.is_none_or(|key| row.provider_key == key))
            .collect();
        let selected = selected::scope(context, input.profiles, input.scopes);
        let review = Review::of(&selection.rows(&rows, &selected), page);
        Ok(Self {
            review,
            selection,
            stops,
            blockers,
            transport,
            jobs,
        })
    }

    /// The same page as if no version of a profile was found for it.
    pub(crate) fn without_profile(&self) -> Core<'static> {
        Core {
            selection: Selection {
                context: self.selection.context.clone(),
                is_structured: self.selection.is_structured,
                active: None,
                profile: None,
                asked_version: None,
            },
            stops: Vec::new(),
            blockers: self.blockers.clone(),
            transport: Vec::new(),
            jobs: self.jobs.clone(),
            review: Review::of(&[], Page::none()),
        }
    }

    pub fn context(&self) -> &Context {
        &self.selection.context
    }

    /// How many of the listed jobs are in one of these states.
    fn count(&self, is_of: impl Fn(&str) -> bool) -> usize {
        let states = self.jobs.iter().filter_map(|job| text(job, "state"));
        states.filter(|state| is_of(state)).count()
    }

    pub fn active_jobs(&self) -> usize {
        self.count(jobs::is_active)
    }

    pub fn failed_jobs(&self) -> usize {
        self.count(|state| state == "failed")
    }

    /// `sourceObservationReview`
    pub fn review(&self) -> Value {
        self.review.told(self.context(), &self.blockers)
    }

    /// `promotionPreview`
    pub fn promotion(&self, input: &Input<'_>) -> Value {
        self.promotion_of(input, Previewed::NONE)
    }

    pub(crate) fn promotion_of(&self, input: &Input<'_>, previewed: Previewed<'_>) -> Value {
        let active = self.selection.active;
        let acting = Acting {
            blockers: &self.blockers,
            active_version: active.and_then(|profile| text(profile, "profileVersion")),
            active_jobs: self.active_jobs(),
            failed_jobs: self.failed_jobs(),
            can_manage: input.can_manage,
            previewed,
        };
        self.review.promotion(self.context(), &acting)
    }

    /// `readiness`
    pub fn readiness(&self, input: &Input<'_>) -> Value {
        json!({
            "freshness": freshness(input),
            "blockers": self.blockers.clone().told(),
            "providerTransport": self.transport,
            "rolloutEnabled": self.stops.is_empty(),
            "rbacAllowed": input.can_manage,
            "auditEvidenceUrl": self.context().supporting_href("audit-evidence"),
        })
    }

    /// `importJobs`
    pub fn import_jobs(&self, input: &Input<'_>) -> Value {
        let of = Selected {
            active: self.selection.active,
            active_jobs: self.active_jobs(),
            blockers: &self.blockers,
            transport: &self.transport,
            is_open: self.stops.is_empty(),
        };
        json!({
            "freshness": freshness(input),
            "activeJobCount": self.active_jobs(),
            "failedJobCount": self.failed_jobs(),
            "selectedScope": jobs::selected(self.context(), input.scopes, input.overview, &of),
            "jobs": self.jobs,
        })
    }
}

/// How much of the overview there is: a page goes on without one that could not be read.
fn freshness(input: &Input<'_>) -> &'static str {
    if input.overview_failed {
        "unavailable"
    } else if input.overview.is_null() {
        "partial"
    } else {
        "fresh"
    }
}

/// `readinessBlockersFor`
fn blockers(
    input: &Input<'_>,
    provider_key: Option<&str>,
    active: Option<&Value>,
    stops: &[&Value],
    transport: &[String],
) -> Names {
    let mut blockers = Names::default();
    if !input.can_manage {
        blockers.add("permission-denied");
    }
    if text(&input.overview["activeJobs"], "completeness") == Some("incomplete") {
        blockers.add("read-model-unavailable");
    }
    if active.is_none() {
        blockers.add("missing-active-profile");
    }
    for stop in stops {
        blockers.add(support::stop_blocker(stop));
    }
    let wanted = provider_key.filter(|key| !key.is_empty());
    for unit in list(&input.overview["readiness"], "units") {
        if wanted.is_some_and(|key| text(unit, "providerKey") != Some(key)) {
            continue;
        }
        support::add_unit(&mut blockers, unit);
    }
    for kind in transport {
        blockers.add(support::transport_blocker(kind));
    }
    blockers
}

//! The records whose status an operator changes together: what they are called,
//! which status each action needs and what their own streams say of them.
use crate::{
    Candidate, Outcome, Refusal, Unread, item,
    selection::{
        BLUEPRINTS, CATEGORIES, COMPONENTS, DIMENSIONS, FIELDS, ITEMS, List, REFERENCE_RECORDS,
        REFERENCE_TYPES,
    },
};
use chase_sets_projection_runner::Fact;
use serde_json::{Value, json};

/// A kind of record, and how `createBulkLifecycleOperations` is set up for it.
#[derive(Debug, PartialEq, Eq)]
pub struct Subject {
    /// The kind of the jobs that change such records.
    pub job: &'static str,
    /// What its streams are called, before the record's id.
    pub stream: &'static str,
    pub list: List,
    pub actions: &'static [Action],
    /// What its commands say of a stream with no record.
    uncreated: &'static str,
    created: &'static str,
    /// The other events of its streams, which leave a record's status alone.
    quiet: &'static [&'static str],
}

/// One change of status.
#[derive(Debug, PartialEq, Eq)]
pub struct Action {
    pub name: &'static str,
    from: &'static str,
    to: &'static str,
    pub event: &'static str,
    /// What the preview says of a record in another status, before it names that.
    pub(crate) blocked: &'static str,
    /// What the command says of one. It archives some drafts too, but a job never gets that far
    /// with one: a draft was in no other status when the preview read it.
    pub(crate) refused: &'static str,
}

macro_rules! subject {
    (
        $jobs:literal, $list:expr, $record:literal, ($first:literal, $firsted:literal),
        $title:literal, $many:literal, $one:literal, ($ends:literal, $bulk:literal),
        [$($quiet:literal),* $(,)?]
    ) => {
        Subject {
            job: concat!("catalog.authoring.", $jobs, ".lifecycle"),
            stream: concat!("catalog.", $record, "-"),
            list: $list,
            actions: &[
                Action {
                    name: $first,
                    from: "draft",
                    to: "active",
                    event: concat!("catalog.", $record, ".", $firsted),
                    blocked: concat!("Only draft ", $title, " can be ", $firsted, "."),
                    refused: concat!("Only draft ", $many, " can be ", $firsted, "."),
                },
                Action {
                    name: "deprecate",
                    from: "active",
                    to: "deprecated",
                    event: concat!("catalog.", $record, ".deprecated"),
                    blocked: concat!("Only active ", $title, " can be deprecated."),
                    refused: concat!("Only active ", $many, " can be deprecated."),
                },
                Action {
                    name: "archive",
                    from: "deprecated",
                    to: "archived",
                    event: concat!("catalog.", $record, ".archived"),
                    blocked: concat!("Only deprecated ", $title, " can be archived", $bulk, "."),
                    refused: concat!("Only ", $ends, " ", $many, " can be archived."),
                },
            ],
            uncreated: concat!($one, " must be created first."),
            created: concat!("catalog.", $record, ".created"),
            quiet: &[$(concat!("catalog.", $record, ".", $quiet)),*],
        }
    };
}

pub static SUBJECTS: [Subject; 8] = [
    subject!(
        "dimensions",
        DIMENSIONS,
        "dimension",
        ("activate", "activated"),
        "Dimensions",
        "dimensions",
        "Dimension",
        ("deprecated", ""),
        [
            "revised",
            "option-added",
            "option-revised",
            "options-reordered",
            "option-deprecated",
            "option-reactivated",
        ]
    ),
    subject!(
        "fields",
        FIELDS,
        "field",
        ("activate", "activated"),
        "Fields",
        "fields",
        "Field",
        ("deprecated", ""),
        ["configured"]
    ),
    subject!(
        "components",
        COMPONENTS,
        "component",
        ("activate", "activated"),
        "Components",
        "components",
        "Component",
        ("deprecated", ""),
        [
            "revised",
            "field-rule-added",
            "field-rule-removed",
            "dimension-rule-added",
            "dimension-rule-removed",
            "rules-configured",
        ]
    ),
    subject!(
        "blueprints",
        BLUEPRINTS,
        "blueprint",
        ("publish", "published"),
        "Blueprints",
        "blueprints",
        "Blueprint",
        ("draft or deprecated", " in bulk"),
        [
            "revised",
            "component-attached",
            "component-detached",
            "fields-set",
            "dimensions-set",
            "product-resolution-rules-set",
        ]
    ),
    subject!(
        "categories",
        CATEGORIES,
        "category",
        ("publish", "published"),
        "Categories",
        "categories",
        "Category",
        ("draft or deprecated", " in bulk"),
        ["revised"]
    ),
    subject!(
        "reference-types",
        REFERENCE_TYPES,
        "reference-type",
        ("publish", "published"),
        "Reference Types",
        "reference types",
        "Reference type",
        ("deprecated", ""),
        ["revised"]
    ),
    subject!(
        "reference-records",
        REFERENCE_RECORDS,
        "reference-record",
        ("publish", "published"),
        "Reference Records",
        "reference records",
        "Reference record",
        ("deprecated", ""),
        ["revised", "aliases-resolved"]
    ),
    Subject {
        job: "catalog.authoring.items.lifecycle",
        stream: item::STREAM,
        list: ITEMS,
        actions: &[Action {
            name: "archive",
            from: "active",
            to: "archived",
            event: "catalog.catalog-item.archived",
            blocked: "Only active Catalog Items can be archived in bulk.",
            refused: "Only draft or active items can be archived.",
        }],
        uncreated: item::UNCREATED,
        created: "catalog.catalog-item.created",
        // Its events are read as `item::State` reads them.
        quiet: &[],
    },
];

/// What `decideBlueprint` asks of a blueprint before it is published.
pub(crate) const UNORDERED: &str =
    "Published blueprints require a canonical order for every dimension.";
pub(crate) const CLOSED: &str =
    "Published blueprints require at least one allowed option for every dimension.";
pub(crate) const CHOOSE_ONE: &str = "Choose at least one record.";

/// `resolveAction`.
pub fn action(subject: &'static Subject, name: &str) -> Result<&'static Action, Refusal> {
    let found = subject.actions.iter().find(|action| action.name == name);
    found.ok_or_else(|| Refusal(format!("Unknown bulk action: {name}.")))
}

impl Action {
    /// `classifyCandidates` of one record, whose row names it and its status.
    pub fn candidate(&self, id: &str, row: Option<(&str, &str)>) -> Candidate {
        let Some((label, status)) = row else {
            let missing = json!({ "id": id, "label": id, "status": "missing" });
            return Candidate::new(missing, Outcome::Skipped, Some("Record was not found."));
        };
        let record = json!({ "id": id, "label": label, "status": status });
        if status == self.from {
            return Candidate::new(record, Outcome::Ready, None);
        }
        let why = format!("{} Current status: {status}.", self.blocked);
        Candidate::new(record, Outcome::Skipped, Some(&why))
    }

    /// The candidate once its command changed it.
    pub fn done(&self, candidate: &mut Candidate) {
        candidate.set("status", self.to);
        candidate.end(Outcome::Succeeded, None);
    }
}

impl Subject {
    pub fn of(job: &str) -> Option<&'static Self> {
        SUBJECTS.iter().find(|subject| subject.job == job)
    }

    /// What it says of a stream with no record, the event that creates one and those
    /// that leave its status alone.
    #[cfg(test)]
    pub(crate) const fn words(&self) -> (&'static str, &'static str, &'static [&'static str]) {
        (self.uncreated, self.created, self.quiet)
    }

    /// What the action's command says of the record its stream leaves, if it refuses
    /// it.
    pub fn decide(&self, action: &Action, history: &[Fact]) -> Result<Option<Refusal>, Unread> {
        let status = if self.quiet.is_empty() {
            let item = item::State::read(history)?;
            item.created().then(|| item.status.to_owned())
        } else {
            self.status(history)?.map(str::to_owned)
        };
        Ok(match status {
            None => Some(self.uncreated.into()),
            Some(status) if status != action.from => Some(action.refused.into()),
            Some(_) if action.event == "catalog.blueprint.published" => {
                unfinished(history)?.map(Refusal::from)
            }
            Some(_) => None,
        })
    }

    /// The status a stream leaves its record in, or None for no record.
    fn status(&self, history: &[Fact]) -> Result<Option<&'static str>, Unread> {
        let (mut created, mut status) = (false, "draft");
        for fact in history {
            let kind = fact.kind.as_str();
            if kind == self.created {
                (created, status) = (true, "draft");
            } else if let Some(action) = self.actions.iter().find(|action| action.event == kind) {
                status = action.to;
            } else if !self.quiet.contains(&kind) {
                return Err(Unread);
            }
        }
        Ok(created.then_some(status))
    }
}

/// What keeps a blueprint from being published: an order that does not name each of its
/// dimensions once and no other (`hasSameMembers`), or a dimension that allows no option.
fn unfinished(history: &[Fact]) -> Result<Option<&'static str>, Unread> {
    let (mut dimensions, mut order): (Vec<&str>, Vec<&str>) = (Vec::new(), Vec::new());
    let mut closed = false;
    for fact in history {
        match fact.kind.as_str() {
            "catalog.blueprint.dimensions-set" => {
                let rules = fact.payload.get("dimensionRules").and_then(Value::as_array);
                let rules = rules.ok_or(Unread)?.iter();
                closed = rules.clone().any(|rule| {
                    let options = rule.get("allowedOptionIds").and_then(Value::as_array);
                    options.is_none_or(Vec::is_empty)
                });
                let rules = rules.map(|rule| rule.get("dimensionId").and_then(Value::as_str));
                dimensions = rules.collect::<Option<_>>().ok_or(Unread)?;
                order.retain(|dimension| dimensions.contains(dimension));
            }
            "catalog.blueprint.product-resolution-rules-set" => {
                let named = fact.payload.get("canonicalDimensionOrder");
                let named = named.and_then(Value::as_array).ok_or(Unread)?.iter();
                order = named
                    .map(Value::as_str)
                    .collect::<Option<_>>()
                    .ok_or(Unread)?;
            }
            _ => {}
        }
    }
    let (mut left, mut right) = (dimensions, order);
    let count = left.len();
    left.sort_unstable();
    right.sort_unstable();
    left.dedup();
    Ok(if left.len() != count || left != right {
        Some(UNORDERED)
    } else {
        closed.then_some(CLOSED)
    })
}

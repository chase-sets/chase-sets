//! What stands in the way of promoting observations by themselves, while nothing is written:
//! `previewObservationDiagnostics` of `source-observation-promotion-reapply-runtime.ts`.
use super::{
    Refusal,
    apply::{Fault, alone::promotable},
    discovery::Reads,
    duplicate::{Card, Items, Verdict},
    mapping::{Ids, Mapping, reference_field},
    plan::{Mode, lacks},
    profile::{Choice, Makes, Version},
    reference::Hierarchy,
    single::{self, Lack, Picture},
    source::Revision,
};
use crate::observation::NOT_FOUND;
use chase_sets_catalog_admin_item_runner::{history::Item as Named, identity::Identity};
use serde_json::{Value, json};
use std::collections::HashSet;

/// `PROMOTION_VALIDATION_PAGE_LIMIT`: of how many observations one preview tells this.
pub const PAGE: usize = 100;
/// `PROMOTION_PREVIEW_CREATE_CATALOG_ITEM_ID`: stands for the Item a promotion would make.
const NEW: &str = "cat_promotion_preview_candidate";
/// What is told of an observation whose promotion would fail before there is a plan. Why is not.
pub const UNVALIDATED: &str = "Promotion preflight could not validate this observation.";

/// What a preview asks of the projected rows, beside the streams of reference data.
#[expect(async_fn_in_trait, reason = "one task previews a promotion")]
pub trait Shown:
    Reads<Error = <Self as Shown>::Fault> + Items + Ids<Error = <Self as Shown>::Fault>
{
    type Fault: Fault;

    /// `getSourceObservationDetail`
    async fn observation(&mut self, id: &str) -> Result<Option<Revision>, <Self as Shown>::Fault>;

    /// `listProfileVersions`
    async fn versions(&mut self, provider: &str) -> Result<Vec<Version>, <Self as Shown>::Fault>;

    /// `loadCurrentCatalogItem`
    async fn item(&mut self, id: &str) -> Result<Option<Named>, <Self as Shown>::Fault>;

    async fn identity(&mut self, item: &Named) -> Result<Identity, <Self as Shown>::Fault>;
}

type Failed<S> = <S as Shown>::Fault;

/// `SourceObservationPromotionPreviewDiagnostic`, but for the observation.
#[derive(Debug, PartialEq)]
pub struct Diagnostic {
    pub code: &'static str,
    pub path: String,
    pub words: String,
    /// Whether its observation is not promoted. An Item may lack part of its name as a draft.
    pub is_blocking: bool,
    /// What the name lacks.
    pub identity: Option<Value>,
}

impl Diagnostic {
    fn blocking(code: &'static str, path: &str, words: impl Into<String>) -> Self {
        Self {
            code,
            path: path.into(),
            words: words.into(),
            is_blocking: true,
            identity: None,
        }
    }

    fn preflight(words: &str) -> Self {
        Self::blocking("runtime-preflight-failed", "observation", words)
    }

    pub fn told(self, observation: &str) -> Value {
        let mut told = json!({
            "observationId": observation,
            "code": self.code,
            "path": self.path,
            "diagnosticText": self.words,
            "blocking": self.is_blocking,
        });
        if let Some(identity) = self.identity {
            told["displayIdentity"] = identity;
        }
        told
    }
}

/// What stands in the way of an observation, or shows it as a draft only.
pub async fn diagnostics<S: Shown>(
    store: &mut S,
    observation: &str,
    as_draft: bool,
) -> Result<Vec<Diagnostic>, Failed<S>> {
    match found(store, observation, as_draft).await {
        Ok(found) => Ok(found),
        Err(fault) => {
            fault.refused()?;
            Ok(vec![Diagnostic::preflight(UNVALIDATED)])
        }
    }
}

async fn found<S: Shown>(
    store: &mut S,
    observation: &str,
    as_draft: bool,
) -> Result<Vec<Diagnostic>, Failed<S>> {
    let Some(row) = store.observation(observation).await? else {
        return Ok(vec![Diagnostic::preflight(NOT_FOUND)]);
    };
    // Reference data becomes no Item, so there is no name to look at.
    if single::is_set(row.kind()) {
        return Ok(Vec::new());
    }
    promotable(&row)?;
    listed(&row, "externalCatalogItemReferences", false)?;
    listed(&row, "externalProductReferences", false)?;
    let versions = store.versions(&row.provider).await?;
    let version = Choice::Now.among(&versions, &row, Makes::Item)?;
    let mapping = Mapping::load(&version.profile, store).await?;
    let mut hierarchy = Hierarchy::shown(store);
    let resolved = hierarchy.resolve(&version.profile, row.facts(), "").await?;
    let is_its_own = ["changed", "promoted"].contains(&row.status.as_str());
    let own = row.item.clone();
    let item = match own.filter(|item| is_its_own && !item.is_empty()) {
        Some(item) => Some(item),
        None => {
            let field = reference_field(row.kind()).map(|field| (field, resolved.target.as_str()));
            let shared = HashSet::new();
            let card = Card::new(&version.profile, &mapping.fields, &row, &shared, field)?;
            match card.resolve(store).await? {
                Verdict::None => None,
                Verdict::Matched(item) => Some(item),
                Verdict::Stopped(_, words) => {
                    let code = "ambiguous-duplicate-candidates";
                    let path = "duplicatePrevention";
                    return Ok(vec![Diagnostic::blocking(code, path, words)]);
                }
            }
        }
    };
    let wanted = single::Wanted {
        version,
        provider: &row.provider,
        external: &row.external,
        mode: item.as_ref().map_or(Mode::Create, |_| Mode::Refresh),
        item: item.as_deref().unwrap_or(NEW),
        facts: row.facts(),
        mapping: &mapping,
        reference: &resolved.target,
        picture: Picture::Named,
    };
    let lacks = wanted.lacks();
    if !lacks.is_empty() {
        let told = |Lack { code, path, words }| Diagnostic::blocking(code, &path, words);
        return Ok(lacks.into_iter().map(told).collect());
    }
    // Only of these cards an Item shows the addresses its provider has.
    if ["pokemon-card", "pokemon-sealed-product"].contains(&row.kind()) {
        listed(&row, "imageUrls", true)?;
    }
    let draft = wanted.draft()?;
    let current = match &item {
        None => None,
        Some(item) => {
            let Some(current) = store.item(item).await? else {
                let code = "missing-catalog-item-target";
                let words =
                    "Catalog Item refresh planning requires the current Catalog Item to exist.";
                return Ok(vec![Diagnostic::blocking(code, "catalogItemId", words)]);
            };
            Some(current)
        }
    };
    let is_shown = current.as_ref().is_some_and(|item| item.status == "active");
    let identity = store.identity(&draft.named_over(current)?).await?;
    if identity.status == "resolved" {
        return Ok(Vec::new());
    }
    let stays_draft = as_draft && !is_shown && !draft.publishes();
    Ok(vec![unresolved(&identity, !stays_draft)])
}

/// Whether a member of what was read of a card is a list, or missing where it may be.
fn listed(row: &Revision, member: &str, is_needed: bool) -> Result<(), Refusal> {
    match row.facts().get(member) {
        Some(Value::Array(_)) => Ok(()),
        None | Some(Value::Null) if !is_needed => Ok(()),
        _ => Err(Refusal::plain(format!("{member} is no list."))),
    }
}

/// `displayIdentityUnresolvableDiagnostic`
fn unresolved(identity: &Identity, is_blocking: bool) -> Diagnostic {
    let (reason, words) = lacks(identity);
    let template = identity.template.as_ref();
    let told = json!({
        "missingTokens": identity.missing,
        "templateKey": template.map(|(key, ..)| key),
        "templateTargetKind": template.map(|(_, kind, _)| kind),
        "templateTargetId": template.and_then(|(.., id)| id.as_ref()),
        "templateReason": reason,
    });
    Diagnostic {
        is_blocking,
        identity: Some(told),
        ..Diagnostic::blocking("display-identity-unresolvable", "displayIdentity", words)
    }
}

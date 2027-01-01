//! `POST /source-observations/bulk-promote/preview`: what a promotion of many would take, and what
//! stands in the way of the first of them. `previewPromotionSelection` of
//! `source-observation-promotion-reapply-runtime.ts`.

use crate::{
    store::{Catalog, Fault},
    token::{Page, confirms},
};
use catalog_source_observation_list::{promotion::promotion, reviewable};
use chase_sets_catalog_api::requests::{Scope, Stop, named};
use chase_sets_catalog_bulk_review_jobs_runner::{
    postgres::{shown::Lookups, targets::Asks},
    promotion::preview::{Diagnostic, PAGE, diagnostics},
};
use chase_sets_event_store::{Pool, column};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use tokio_postgres::types::Type;

const COUNTED: &str = "SELECT COUNT(*) AS matched, COUNT(*) FILTER (WHERE status IN ('observed', 'changed')) AS eligible, MD5(COALESCE(STRING_AGG(CASE WHEN status IN ('observed', 'changed') THEN observation_id || ':' || source_record_hash END, ',' ORDER BY observation_id), '')) AS fingerprint FROM catalog_source_observations WHERE observation_id = ANY($1)";
const LOCKED: &str = "SELECT observation_id FROM catalog_source_observations WHERE observation_id = ANY($1) ORDER BY observation_id FOR SHARE";
const PAGED: &str = "SELECT observation_id FROM catalog_source_observations WHERE observation_id = ANY($1) AND status IN ('observed', 'changed') AND ($2::text IS NULL OR observation_id > $2) ORDER BY observation_id ASC LIMIT $3";
/// One more than a preview looks at says that there are more.
const MOST: i64 = PAGE as i64 + 1;

/// What somebody wants promoted: the observations they name, or all that a filter finds.
pub struct Asked {
    pub ids: Vec<String>,
    /// It finds everything beside ids, and nothing is asked of it then.
    pub scope: Scope,
    pub as_draft: bool,
}

impl Asked {
    pub fn read(sent: &Value) -> Result<Self, Stop> {
        let ids = named(sent)?;
        let scope = sent.get("scope").filter(|_| ids.is_empty());
        Ok(Self {
            ids,
            scope: Scope::read(scope),
            as_draft: sent["promoteAsDraft"] == true,
        })
    }

    /// `lockSourceObservationsForPromotion`: nobody changes what would be promoted until the
    /// transaction ends.
    pub async fn lock(&self, catalog: &mut Catalog) -> Result<(), Fault> {
        if !self.ids.is_empty() {
            catalog
                .ask(LOCKED, &[(&self.ids, Type::TEXT_ARRAY)])
                .await?;
        } else if let Some(eligible) = promotion(&self.scope.input(), None, MOST).eligible {
            catalog.select(&eligible.lock).await?;
        }
        Ok(())
    }

    /// `listSourceObservationIdsForPromotion` of the filter, the last observed first.
    pub async fn found(&self, catalog: &mut Catalog) -> Result<Vec<String>, Fault> {
        match reviewable(self.scope.input()) {
            Some(asked) => listed(&catalog.select(&asked).await?),
            None => Ok(Vec::new()),
        }
    }

    async fn counted(&self, catalog: &mut Catalog) -> Result<Counted, Fault> {
        if !self.ids.is_empty() {
            let rows = catalog
                .ask(COUNTED, &[(&self.ids, Type::TEXT_ARRAY)])
                .await?;
            let row = rows.first().ok_or_else(nothing)?;
            return Ok(Counted {
                matched: column(row, 0)?,
                eligible: column(row, 1)?,
                fingerprint: column(row, 2)?,
            });
        }
        let input = self.scope.input();
        let asked = promotion(&input, None, MOST);
        let rows = catalog.select(&asked.matched).await?;
        let matched = column(rows.first().ok_or_else(nothing)?, 0)?;
        let Some(eligible) = asked.eligible else {
            return Ok(Counted {
                matched,
                ..Counted::default()
            });
        };
        let rows = catalog.select(&eligible.count).await?;
        let row = rows.first().ok_or_else(nothing)?;
        Ok(Counted {
            matched,
            eligible: column(row, 0)?,
            fingerprint: column(row, 1)?,
        })
    }

    /// `listSourceObservationIdsForPromotionValidation`
    async fn page(&self, catalog: &mut Catalog, after: Option<&str>) -> Result<Vec<String>, Fault> {
        if !self.ids.is_empty() {
            let binds = [
                (&self.ids as _, Type::TEXT_ARRAY),
                (&after as _, Type::TEXT),
                (&MOST as _, Type::INT8),
            ];
            return listed(&catalog.ask(PAGED, &binds).await?);
        }
        match promotion(&self.scope.input(), after, MOST).eligible {
            Some(eligible) => listed(&catalog.select(&eligible.page).await?),
            None => Ok(Vec::new()),
        }
    }
}

fn nothing() -> Fault {
    Fault::Failed(chase_sets_api_mounts::Failed("a count has no row".into()))
}

fn listed(rows: &[tokio_postgres::Row]) -> Result<Vec<String>, Fault> {
    let ids = rows.iter().map(|row| Ok(column(row, 0)?));
    ids.collect()
}

#[derive(Default)]
struct Counted {
    matched: i64,
    eligible: i64,
    fingerprint: String,
}

/// `SourceObservationPromotionPreview`
pub struct Preview {
    /// As its reader is told it.
    pub told: Value,
    /// The observations that cannot be promoted, some more than once.
    pub blocked: Vec<String>,
}

pub async fn preview(
    catalog: &mut Catalog,
    asked: &Asked,
    after: Option<&str>,
) -> Result<Preview, Fault> {
    let counted = asked.counted(catalog).await?;
    let mut covered = asked.page(catalog, after).await?;
    let is_partial = covered.len() > PAGE;
    covered.truncate(PAGE);
    let mut told = Vec::new();
    let mut blocked = Vec::new();
    for id in &covered {
        for found in diagnostics(&mut Lookups(&mut *catalog), id, asked.as_draft).await? {
            if found.is_blocking {
                blocked.push(id.clone());
            }
            told.push(Diagnostic::told(found, id));
        }
    }
    let told = json!({
        "matched": counted.matched,
        "eligible": counted.eligible,
        "terminal": (counted.matched - counted.eligible).max(0),
        "scope": asked.scope.told(),
        "fingerprint": counted.fingerprint,
        "validation": {
            "promoteAsDraft": asked.as_draft,
            "pageLimit": PAGE,
            "coveredObservationIds": covered,
            "coverage": if is_partial { "partial" } else { "complete" },
            "continuation": covered.last().filter(|_| is_partial),
            "diagnostics": told,
        },
    });
    Ok(Preview { told, blocked })
}

/// `SourceObservationPromotionPreview`, from the start on, for a page that shows it beside others.
pub async fn previewed(db: &Pool, sent: &Value) -> Result<Value, Stop> {
    let asked = Asked::read(sent)?;
    let mut catalog = Catalog::plain(db).await?;
    Ok(preview(&mut catalog, &asked, None).await?.told)
}

/// The answer to whoever looks. Only what is told from the start on can be confirmed.
pub async fn told(db: &Pool, sent: &Value) -> Result<Value, Stop> {
    let asked = Asked::read(sent)?;
    let page = Page::read(sent)?;
    let after = sent["validationAfter"].as_str().map(js::trim);
    let after = after.filter(|after| !after.is_empty());
    let mut catalog = Catalog::plain(db).await?;
    let preview = preview(&mut catalog, &asked, after).await?;
    let token = after.is_none().then(|| confirms(&asked, &preview, &page));
    let mut told = preview.told;
    told["previewToken"] = token.into();
    Ok(told)
}

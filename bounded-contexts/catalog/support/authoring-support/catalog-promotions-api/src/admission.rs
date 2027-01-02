//! `POST /source-observations/bulk-promote/jobs`: leaves a promotion of many to the workers, but only while the preview that somebody confirmed still says what it would take.
//! `admitBulkPromotionJob` of `source-observation-bulk-review-job-runtime.ts`.

use crate::{
    preview::{Asked, preview},
    store::{Catalog, Fault},
    token::{Page, confirms},
};
use chase_sets_api_mounts::{Answer, Caller};
use chase_sets_catalog_api::requests::{Stop, promote, scope};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::rollout::{Rollout, Work};
use chase_sets_event_store::{Pool, Trace};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::Value;

pub const STALE: &str = "Preview this promotion again: it is missing its preview, or the observations changed since that preview.";

/// Every setting that may stop a promotion, bind its job to a send window or stop a profile version
/// from being put in force. The host answers these routes only where none does, so it needs each as the
/// TypeScript API has it.
pub const SETTINGS: [&str; 14] = [
    "CATALOG_INTEGRATION_CONTROL_PLANE_MODE",
    "CATALOG_INTEGRATION_PROMOTION_DISABLED",
    "CATALOG_INTEGRATION_PROMOTION_UNITS_DISABLED",
    "CATALOG_INTEGRATION_REAPPLY_DISABLED",
    "CATALOG_INTEGRATION_REAPPLY_UNITS_DISABLED",
    "CATALOG_INTEGRATION_MAGIC_PRODUCTION_SIGNOFF_REFERENCE",
    "CATALOG_INTEGRATION_ONE_PIECE_PRODUCTION_SIGNOFF_REFERENCE",
    "CATALOG_INTEGRATION_POKEMON_PRODUCTION_SIGNOFF_REFERENCE",
    "CATALOG_INTEGRATION_YUGIOH_PRODUCTION_SIGNOFF_REFERENCE",
    "CATALOG_INTEGRATION_LORCANA_PRODUCTION_SIGNOFF_REFERENCE",
    "DEPLOYMENT_ENVIRONMENT",
    "NODE_ENV",
    "CATALOG_PROVIDER_SEND_WINDOW_ENABLED",
    "CATALOG_INTEGRATION_ACTIVATION_MODE",
];

/// Whether nothing stops any work of this kind, or binds its job to a send window. Where something
/// does, the TypeScript API tells what.
pub fn is_open(work: Work, setting: impl Fn(&str) -> Option<String>) -> bool {
    let binds = setting(SETTINGS[12]).is_some_and(|value| !["", "false"].contains(&value.as_str()));
    // An activation sends nothing and queues nothing.
    let binds = binds && work != Work::Activation;
    !binds && Rollout::read(work, setting).is_ok_and(|rollout| rollout.is_open())
}

pub async fn answer(
    db: &Pool,
    caller: &Caller,
    trace: Option<&Trace>,
    sent: &Value,
) -> Result<Answer, Stop> {
    let token = js::trim(sent["previewToken"].as_str().unwrap_or_default());
    let queued = match token {
        "" => None,
        token => queued(db, (caller, trace), sent, token).await?,
    };
    Ok(match queued {
        Some(job) => Answer::new(StatusCode::ACCEPTED, job),
        None => Answer::error(StatusCode::CONFLICT, "stale_promotion_preview", STALE),
    })
}

/// None where the preview says something else by now. All of it is one look at the database, and the
/// observations stay as they are until the job is stored.
async fn queued(
    db: &Pool,
    by: (&Caller, Option<&Trace>),
    sent: &Value,
    token: &str,
) -> Result<Option<Value>, Stop> {
    let asked = Asked::read(sent)?;
    let page = Page::read(sent)?;
    let mut catalog = Catalog::plain(db).await?;
    // Dropped before its end, a transaction leaves nothing behind.
    catalog.0.begin().await?;
    let snapshot = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ";
    catalog.0.batch(snapshot).await?;
    let found = match checked(&mut catalog, &asked, &page, token).await {
        Ok(Some(found)) => found,
        Ok(None) | Err(Fault::Moved) => {
            // A connection that cannot roll back is closed, which does.
            let _ = catalog.0.rollback().await;
            return Ok(None);
        }
        Err(fault) => return Err(fault.into()),
    };
    let scope = scope(&sent["scope"])?;
    let job = promote(
        &mut catalog.0,
        by,
        (&asked.ids, &scope),
        &found,
        asked.as_draft,
    );
    match job.await {
        Ok(job) => {
            catalog.0.commit().await?;
            Ok(Some(job))
        }
        Err(stop) => {
            let _ = catalog.0.rollback().await;
            Err(stop)
        }
    }
}

/// The observations that the filter finds, if there is one and the token still holds.
async fn checked(
    catalog: &mut Catalog,
    asked: &Asked,
    page: &Page,
    token: &str,
) -> Result<Option<Vec<String>>, Fault> {
    asked.lock(catalog).await?;
    let preview = preview(catalog, asked, None).await?;
    if confirms(asked, &preview, page) != token {
        return Ok(None);
    }
    Ok(Some(match asked.ids.is_empty() {
        true => asked.found(catalog).await?,
        false => Vec::new(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_catalog_api::SEND_WINDOW;
    use chase_sets_catalog_bulk_review_jobs_runner::promotion::rollout;

    #[test]
    fn every_setting_that_may_stop_a_promotion_is_named() {
        let mut all = rollout::SETTINGS.to_vec();
        all.extend([rollout::ENVIRONMENT, "NODE_ENV", SEND_WINDOW]);
        assert_eq!(SETTINGS[..13], all);
        let mut of_activation = rollout::ACTIVATION_SETTINGS.iter();
        assert!(of_activation.all(|name| SETTINGS.contains(name)));
    }

    #[test]
    fn anything_that_stops_a_promotion_leaves_all_of_them_to_the_typescript_api() {
        let work = |work, name: &'static str, value: &'static str| {
            is_open(work, |asked| (asked == name).then(|| value.to_owned()))
        };
        let with = |name, value| work(Work::Promotion, name, value);
        assert!(is_open(Work::Promotion, |_| None) && is_open(Work::Reapply, |_| None));
        for (name, value, open) in [
            (SETTINGS[1], "all", true),
            (SETTINGS[3], "tcgdex", false),
            (SETTINGS[4], "all", false),
            (SETTINGS[10], "production", false),
            (SETTINGS[12], "true", false),
        ] {
            assert_eq!(work(Work::Reapply, name, value), open, "{name}={value}");
        }
        for (name, value, open) in [
            (SETTINGS[1], "all", true),
            (SETTINGS[12], "true", true),
            (SETTINGS[13], "none", true),
            (SETTINGS[13], "test-profiles-only", false),
            (SETTINGS[10], "production", false),
        ] {
            assert_eq!(work(Work::Activation, name, value), open, "{name}={value}");
        }
        for (name, value, open) in [
            (SETTINGS[0], "open", true),
            (SETTINGS[0], "read-only", false),
            (SETTINGS[0], "anything", false),
            (SETTINGS[1], "false", true),
            (SETTINGS[1], "tcgdex", false),
            (SETTINGS[1], "nobody", false),
            (SETTINGS[2], "all", false),
            // What stops only a new reading stops no promotion.
            (SETTINGS[3], "all", true),
            // In production the games need their signoffs.
            (SETTINGS[10], "production", false),
            (SETTINGS[11], "production", false),
            (SETTINGS[12], "", true),
            (SETTINGS[12], "false", true),
            (SETTINGS[12], "true", false),
            (SETTINGS[12], "0", false),
        ] {
            assert_eq!(with(name, value), open, "{name}={value}");
        }
    }
}

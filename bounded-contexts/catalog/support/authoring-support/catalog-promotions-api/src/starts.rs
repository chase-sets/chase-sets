//! What has a provider read: `POST /source-observations/catalog-sync-scope/runs` for every provider of a
//! set, and `POST /source-observations/integration-jobs` for one import or for what was promoted before.
//! Neither asks a provider. The workers do, once a job is stored. `enqueueCatalogSyncRun` of
//! `source-observation-catalog-sync-run-runtime.ts` and `enqueueIntegrationJob` of
//! `source-observation-integration-job-runtime.ts`.

use crate::reapply::{NONE, finds_some, found, is_same, kept, mode, versions};
use chase_sets_api_mounts::{Answer, Failed, coerce};
use chase_sets_catalog_api::requests::{
    Asked, Stop, UNSUPPORTED, import, job_context, sync_run, sync_scope, under_way,
};
use chase_sets_catalog_integration_jobs_runner::{
    job::Scope,
    postgres::{Reads, Writes},
    profile::chosen,
};
use chase_sets_catalog_scope_sync_batch_runner::postgres::{Settings, Start, Started, start};
use chase_sets_event_store::{Session, create_id};
use chase_sets_projection_runner::{postgres::Error, time};
use http::{HeaderValue, StatusCode, header::RETRY_AFTER};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{
    sync::Mutex,
    time::{Instant, sleep},
};
use tokio_postgres::{
    Row,
    types::{ToSql, Type},
};

/// The host answers both only where nothing stops an import, and the second only where nothing stops
/// a new reading of what was promoted either.
pub const SYNCED: &str = "/api/catalog/source-observations/catalog-sync-scope/runs";
pub const QUEUED: &str = "/api/catalog/source-observations/integration-jobs";

/// How long somebody else may take to start the same sync.
const PATIENCE: Duration = Duration::from_secs(5);
const PAUSE: Duration = Duration::from_millis(250);

pub const AGAIN: &str = "importAgain must be true or false.";
pub const SINCE: &str = "previewedAt is required to import again. Send the time the set was read.";
pub const BUSY: &str = "Another request is starting this sync. Try again shortly.";
/// The provider whose requests cost credits: `catalogSyncProviderConsumesCredits`.
const PAID: &str = "scrydex";
pub const NEEDS_LIMIT: &str = "Scrydex spends credits, and a sync of one set has no credit limit. It only skips Scrydex units that are already imported. Preview a scope sync batch to import them, or leave them out here.";
/// How a refusal begins that is about the scope. Any other says what the Catalog lacks.
const OF_SCOPE: [&str; 2] = ["Catalog sync scope", "Set-name discovery requires"];

/// A connection with a transaction of its own.
struct Held(Mutex<Session>);

impl Reads for Held {
    async fn read(
        &self,
        sql: &'static str,
        binds: &[(&(dyn ToSql + Sync), Type)],
    ) -> Result<Vec<Row>, Error> {
        let rows = self.0.lock().await.query(sql, binds).await;
        rows.map_err(|_| Error::Database)
    }
}

impl Writes for Held {
    async fn change(
        &self,
        sql: &'static str,
        binds: &[(&(dyn ToSql + Sync), Type)],
    ) -> Result<u64, Error> {
        let changed = self.0.lock().await.execute(sql, binds).await;
        changed.map_err(|_| Error::Database)
    }

    async fn mint(&self, prefix: &'static str) -> Result<String, Error> {
        Ok(create_id(prefix))
    }
}

fn refused(code: &str, told: &str) -> Stop {
    Stop::Told(Answer::error(StatusCode::BAD_REQUEST, code, told))
}

/// Its requests cost credits, and only a batch has a limit of them.
fn needs_limit() -> Stop {
    let code = "credit_limit_required";
    Stop::Told(Answer::error(StatusCode::CONFLICT, code, NEEDS_LIMIT))
}

/// When the operator read the set that is to be imported again, if it is.
enum Again {
    No,
    Since(String),
    /// A form of time that only the TypeScript API reads.
    Elsewhere,
}

impl Again {
    fn read(sent: &Value) -> Result<Self, Stop> {
        match sent.get("importAgain") {
            None | Some(Value::Bool(false)) => return Ok(Self::No),
            Some(Value::Bool(true)) => {}
            Some(_) => return Err(refused("invalid_import_again", AGAIN)),
        }
        let Some(at) = sent["previewedAt"].as_str() else {
            return Err(refused("invalid_previewed_at", SINCE));
        };
        Ok(match time::parse(at) {
            time::Parsed::Ms(at) => time::iso(at).map_or(Self::Elsewhere, Self::Since),
            _ => Self::Elsewhere,
        })
    }
}

pub async fn sync(of: &Asked<'_>, settings: &Settings, sent: &Value) -> Result<Answer, Stop> {
    let since = match Again::read(sent)? {
        Again::No => None,
        Again::Since(at) => Some(at),
        Again::Elsewhere => return Ok(Answer::relayed()),
    };
    let scope = sync_scope(sent.get("scope")).map_err(|told| refused("invalid_scope", told))?;
    let context = job_context(of.caller, of.trace);
    let asked = Start::alone(&scope, &context, since.as_deref());
    let until = Instant::now() + PATIENCE;
    let run = loop {
        match started(of, settings, &asked).await? {
            Started::Run(run) => break run,
            Started::Refused(words) if OF_SCOPE.iter().any(|of| words.starts_with(of)) => {
                return Err(refused("invalid_scope", &words));
            }
            Started::Refused(words) => return Err(Failed(words).into()),
            Started::NeedsLimit => return Err(needs_limit()),
            Started::Elsewhere => return Ok(Answer::relayed()),
            Started::Later if Instant::now() < until => sleep(PAUSE).await,
            Started::Later => {
                let code = "sync_run_busy";
                let mut busy = Answer::error(StatusCode::SERVICE_UNAVAILABLE, code, BUSY);
                let shortly = HeaderValue::from_static("1");
                busy.headers.push((RETRY_AFTER, shortly));
                return Ok(busy);
            }
        }
    };
    let run = sync_run(of.db, &run, of.caller).await?;
    let run = run.ok_or_else(|| Failed("a sync that was started is not there".into()))?;
    Ok(Answer::new(StatusCode::ACCEPTED, run))
}

/// All of it is one transaction, which leaves nothing behind unless there is a run.
async fn started(of: &Asked<'_>, settings: &Settings, asked: &Start<'_>) -> Result<Started, Stop> {
    let mut db = of.db.session().await?;
    db.begin().await?;
    let held = Held(Mutex::new(db));
    let started = start(&held, settings, asked).await;
    let mut db = held.0.into_inner();
    let started = started.map_err(|_| Failed("a sync could not be started".into()))?;
    match started {
        Started::Run(_) => db.commit().await?,
        // A connection that cannot roll back is closed, which does.
        _ => drop(db.rollback().await),
    }
    Ok(started)
}

/// `parseIntegrationJobScope` and `normalizeIntegrationJobScope`. What is no text is as good as
/// missing.
fn scope(sent: &Value) -> Scope {
    let text = |names: &[&str]| {
        let said = names.iter().filter_map(|name| sent[*name].as_str());
        said.map(str::to_owned).next()
    };
    let provider = text(&["provider", "source"]);
    let is_tcgplayer = provider
        .as_deref()
        .is_some_and(|provider| provider.to_lowercase() == "tcgplayer");
    let of = |names: &[&str], more: &[&str]| {
        let names = [names, if is_tcgplayer { more } else { &[] }].concat();
        text(&names)
    };
    Scope::read(&json!({
        "provider": provider,
        "profileKey": text(&["profileKey"]),
        "ingestionUnitKey": text(&["ingestionUnitKey", "unitKey"]),
        "language": text(&["language", "languageCode"]),
        "seriesId": text(&["seriesId"]),
        "setId": text(&["expansionId", "setId"]),
        "productLineId": of(&["productLineId", "categoryId"], &["seriesId"]),
        "setName": of(&["setName", "cleanSetName", "expansionName"], &["setId"]),
        "productId": of(&["productId"], &["tcgplayerProductId"]),
    }))
}

pub async fn queue(of: &Asked<'_>, sent: &Value) -> Result<Answer, Stop> {
    let scope = scope(&sent["scope"]);
    let job = match coerce::string(&sent["action"]).as_deref() {
        Some("import") if scope.is_tcgplayer() => {
            // Its cards come from the operator's browser alone.
            let code = "unsupported_action";
            return Ok(Answer::error(StatusCode::CONFLICT, code, UNSUPPORTED));
        }
        // Which provider sells one product by its own id is for the TypeScript API to say.
        Some("import") if scope.of("productId").is_some() => return Ok(Answer::relayed()),
        Some("import") => imported(of, &scope).await?,
        Some("reapply") if finds_some(&scope) => found(of, &scope, mode(sent)).await?,
        Some("reapply") => return Err(refused("selection_required", NONE)),
        _ => return Err(refused("invalid_action", "Unknown integration job action.")),
    };
    Ok(Answer::new(StatusCode::ACCEPTED, job))
}

/// Whoever asks for the same import again while the first is under way is told of that one.
async fn imported(of: &Asked<'_>, scope: &Scope) -> Result<Value, Stop> {
    let stored = versions(of.db, None).await?;
    let version = chosen(&stored, scope, None);
    let snapshot = kept(version.map_err(|told| refused("invalid_scope", &told))?)?;
    let provider = snapshot["providerKey"].as_str().unwrap_or_default();
    if provider.to_lowercase() == PAID {
        return Err(needs_limit());
    }
    let jobs = under_way(of.db, "import", of.caller).await?;
    let scope = scope.value();
    let own = jobs.into_iter().find(|job| {
        job["scope"] == scope
            && job["reapplyProfileMode"].is_null()
            && is_same(&job["profileSnapshot"], &snapshot)
    });
    match own {
        Some(job) => Ok(job),
        None => import(of, &scope, &snapshot).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_scope_is_read_as_the_typescript_reads_it() {
        let read = |sent: Value| scope(&sent).value();
        assert_eq!(
            read(json!({
                "source": " tcgdex ", "unitKey": "u", "languageCode": "en", "language": 1, "categoryId": "3",
                "seriesId": "base", "setId": "base1", "expansionName": " Base ", "tcgplayerProductId": "7",
            })),
            json!({
                "provider": "tcgdex", "ingestionUnitKey": "u", "language": "en", "seriesId": "base",
                "setId": "base1", "productLineId": "3", "setName": "Base",
            })
        );
        // The marketplace's own words for a place are read for it alone.
        assert_eq!(
            read(
                json!({ "provider": "TCGplayer", "seriesId": "3", "setId": "Base", "tcgplayerProductId": "7" })
            ),
            json!({
                "provider": "TCGplayer", "seriesId": "3", "setId": "Base", "productLineId": "3",
                "setName": "Base", "productId": "7",
            })
        );
        for sent in [json!("tcgdex"), json!(1), json!(["tcgdex"]), Value::Null] {
            assert_eq!(read(sent), json!({}));
        }
    }

    #[test]
    fn an_import_is_repeated_only_since_a_time_that_can_be_read() {
        let read = |sent: Value| match Again::read(&sent) {
            Ok(Again::No) => "no".into(),
            Ok(Again::Since(at)) => at,
            Ok(Again::Elsewhere) => "elsewhere".into(),
            Err(Stop::Told(answer)) => answer.status.to_string(),
            Err(Stop::Failed(failed)) => failed.0,
        };
        assert_eq!(read(json!({ "previewedAt": 7 })), "no");
        assert_eq!(read(json!({ "importAgain": false })), "no");
        for again in [json!(null), json!("true"), json!(1)] {
            assert_eq!(read(json!({ "importAgain": again })), "400 Bad Request");
        }
        assert_eq!(read(json!({ "importAgain": true })), "400 Bad Request");
        for (at, is) in [
            ("2027-03-02T05:04:05.6789+02:00", "2027-03-02T03:04:05.678Z"),
            ("Jan 2 2027", "elsewhere"),
            ("soon", "elsewhere"),
        ] {
            assert_eq!(read(json!({ "importAgain": true, "previewedAt": at })), is);
        }
    }
}

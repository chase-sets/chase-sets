//! What a provider lists, all of it read before any is kept (`collectTargetOptions`).
use super::{CATALOG, READING, Settings, Stop, get};
use crate::{
    observation::{Observation, Target},
    options::{self, Key},
    profile::{Question, Tcgdex},
    rollout::Access,
    scope::UNQUALIFIED,
    sources::{self, Source},
};
use chase_sets_projection_runner::{
    js,
    postgres::{Error, Handler, append::now, steps::Steps},
    signals,
};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};
use tokio::time::Instant;

/// How long the English pages of one list may take. An option whose page is not read by
/// then has no alias, as one whose page cannot be read has none.
const ALIASES: Duration = Duration::from_secs(10);

/// The read of `createPgCatalogProviderOptionQueryCacheStore`, of options that may still
/// be used.
pub(super) const STORED: &str = "SELECT items_json
         FROM catalog_provider_option_query_cache
         WHERE cache_key = $1 AND stale_until >= $2::text::timestamptz";
/// Its write. The options are fresh for a quarter of an hour and usable for a day
/// (`DEFAULT_FRESH_TTL_SECONDS`, `DEFAULT_STALE_TTL_SECONDS`).
pub(super) const STORE: &str = "INSERT INTO catalog_provider_option_query_cache (
         cache_key,
         provider_key,
         profile_key,
         profile_version,
         ingestion_unit_key,
         query_kind,
           language_code,
           parent_value,
           items_json,
           item_count,
           total_count,
           page_size,
           fetched_at,
           expires_at,
           stale_until,
           diagnostic_code,
           diagnostic_text,
           updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, '', $8::text::jsonb, $9, NULL, NULL,
           $10::text::timestamptz,
           $10::text::timestamptz + interval '15 minutes',
           $10::text::timestamptz + interval '24 hours',
           NULL, NULL, now())
         ON CONFLICT (cache_key) DO UPDATE SET
           items_json = EXCLUDED.items_json,
           item_count = EXCLUDED.item_count,
           total_count = EXCLUDED.total_count,
           page_size = EXCLUDED.page_size,
           fetched_at = EXCLUDED.fetched_at,
           expires_at = EXCLUDED.expires_at,
           stale_until = EXCLUDED.stale_until,
           diagnostic_code = EXCLUDED.diagnostic_code,
           diagnostic_text = EXCLUDED.diagnostic_text,
           updated_at = now()";

/// Two alerts read how many of a provider's questions end in `failure`.
const QUESTIONS: &str = "chase_sets_catalog_integration_option_queries_total";

/// What a provider listed for one target.
pub struct Listing {
    pub target: Target,
    pub observations: Vec<Observation>,
}

/// Reads what every question asks for. One that cannot be answered fails them all, before
/// any list is kept.
pub async fn read(
    steps: &mut Steps<'_>,
    settings: &Settings,
    questions: Vec<Question>,
) -> Result<Vec<Listing>, Stop> {
    let mut lists = Lists {
        settings,
        until: Instant::now() + READING,
        read: HashMap::new(),
    };
    let mut seen = HashSet::new();
    let mut listings = Vec::with_capacity(questions.len());
    for question in questions {
        let target = &question.target;
        let access = settings
            .rollout
            .access(&target.provider_key, &target.unit_key);
        let is_stored = matches!(access, Access::CacheOnly);
        let answer = match is_stored {
            true => stored(steps, &question).await,
            false => asked(steps, &mut lists, &question).await,
        };
        if let Some(labels) = counted(target, is_stored, answer.as_ref().err()) {
            signals::count(QUESTIONS, &labels);
        }
        let observations = answer?;
        for observation in &observations {
            let identity = observation.identity();
            if seen.contains(&identity) {
                return Err(Stop::Failed(format!(
                    "Duplicate Provider Scope Observation identity '{identity}'."
                )));
            }
            seen.insert(identity);
        }
        listings.push(Listing {
            target: question.target,
            observations,
        });
    }
    Ok(listings)
}

/// What a question adds to the host's metrics (`recordProviderOptionQuery`), by how it ended.
/// None where whoever holds the lease now asks again.
pub(super) fn counted<'a>(
    target: &'a Target,
    is_stored: bool,
    stop: Option<&Stop>,
) -> Option<[(&'static str, &'a str); 9]> {
    let (status, source, result, is_degraded) = match stop {
        Some(Stop::Database(Error::Drain | Error::Lease)) => return None,
        Some(_) => ("error", "none", "failure", true),
        None if is_stored => ("stale", "cache", "success", true),
        None => ("bypass", "live", "success", false),
    };
    let flag = |is_so| if is_so { "true" } else { "false" };
    Some([
        ("context", "catalog"),
        ("provider", &target.provider_key),
        ("query_kind", &target.query_kind),
        ("cache_status", status),
        ("cache_source", source),
        ("result", result),
        ("degraded", flag(is_degraded)),
        ("cache_only", flag(is_stored)),
        ("force_refresh", "true"),
    ])
}

/// Asks a provider for a list and stores its options, which operators pick from too.
async fn asked(
    steps: &mut Steps<'_>,
    lists: &mut Lists<'_>,
    question: &Question,
) -> Result<Vec<Observation>, Stop> {
    let records = lists.records(question).await?;
    let fetched = now()?;
    let key = Key::of(question);
    let of = question.clone();
    let made = aside(move || {
        let options = options::options(&of, &records);
        let count = i32::try_from(options.len()).ok()?;
        let observations = observed(&of.target, &options)?;
        Some((js::stringify(&Value::Array(options)), count, observations))
    });
    let (options, count, observations) = made.await?.ok_or(Error::State)?;
    steps
        .on(CATALOG, async |handler: &mut Handler<'_>| {
            let store = handler.prepare(STORE).await?;
            handler
                .execute(
                    &store,
                    &[
                        &key.hash(),
                        &key.provider_key,
                        &key.profile_key,
                        &key.profile_version,
                        &key.unit_key,
                        &key.query_kind,
                        &key.language_code,
                        &options,
                        &count,
                        &fetched,
                    ],
                )
                .await
                .map(drop)
        })
        .await?;
    Ok(observations)
}

/// The options stored earlier, where a provider may not be asked.
async fn stored(steps: &mut Steps<'_>, question: &Question) -> Result<Vec<Observation>, Stop> {
    let (key, at) = (Key::of(question).hash(), now()?);
    let options = steps
        .on(CATALOG, async |handler: &mut Handler<'_>| {
            let stored = handler.prepare(STORED).await?;
            let rows = handler.query(&stored, &[&key, &at]).await?;
            rows.first().map(|row| get::<Value>(row, 0)).transpose()
        })
        .await?;
    let target = question.target.clone();
    aside(move || observed(&target, options?.as_array()?))
        .await?
        .ok_or_else(|| {
            Stop::Failed("Provider option query cache is empty for cache-only mode.".into())
        })
}

/// None where one of them is no option.
fn observed(target: &Target, options: &[Value]) -> Option<Vec<Observation>> {
    let listed = options::listed(options)?;
    let observations = listed.iter().map(|listed| Observation::of(target, listed));
    Some(observations.collect())
}

/// Runs what would keep the lease from being renewed on a thread of its own.
async fn aside<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, Error> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|_| Error::State)
}

/// The lists of one provider that were read so far.
struct Lists<'a> {
    settings: &'a Settings,
    until: Instant,
    /// By how each is read and its address, so that none is asked for twice.
    read: HashMap<(Source, String), Arc<Vec<Value>>>,
}

impl Lists<'_> {
    /// The records that answer a question.
    async fn records(&mut self, question: &Question) -> Result<Arc<Vec<Value>>, Stop> {
        let source = question.source;
        let language_code = question.target.language_code;
        let tcgdex = question.tcgdex.as_ref();
        let Some(url) = source.url(tcgdex, language_code) else {
            return Ok(Arc::new(sources::languages(&question.languages)));
        };
        let records = self.list(source, url).await?;
        match tcgdex {
            Some(tcgdex) if language_code != UNQUALIFIED => {
                self.aliased(source, tcgdex, language_code, records).await
            }
            _ => Ok(records),
        }
    }

    async fn list(&mut self, source: Source, url: String) -> Result<Arc<Vec<Value>>, Stop> {
        let key = (source, url);
        if let Some(records) = self.read.get(&key) {
            return Ok(records.clone());
        }
        let body = self
            .settings
            .providers
            .list(source, &key.1, self.until, READING)
            .await
            .map_err(Stop::Failed)?;
        let records = aside(move || source.records(&body)).await?;
        let records = Arc::new(records.map_err(Stop::Failed)?);
        self.read.insert(key, records.clone());
        Ok(records)
    }

    /// The series or sets of a list in another language, each with the alias its English
    /// page gives it.
    async fn aliased(
        &self,
        source: Source,
        tcgdex: &Tcgdex,
        language_code: &'static str,
        records: Arc<Vec<Value>>,
    ) -> Result<Arc<Vec<Value>>, Stop> {
        let ids = records.iter().enumerate();
        let ids: Vec<_> = ids
            .filter_map(|(at, record)| Some((at, source.id(record)?.to_owned())))
            .collect();
        let urls = ids.iter().map(|(_, id)| source.english_url(tcgdex, id));
        let until = self.until.min(Instant::now() + ALIASES);
        let pages = self.settings.providers.pages(urls.collect(), until).await;
        let aliased = aside(move || {
            let mut records = records.to_vec();
            for record in &mut records {
                record["aliases"] = Value::Array(Vec::new());
            }
            for ((at, id), page) in ids.iter().zip(pages) {
                let alias = page.and_then(|page| source.alias(id, language_code, &page));
                records[*at]["aliases"] = alias.into_iter().collect();
            }
            records
        });
        Ok(Arc::new(aliased.await?))
    }
}

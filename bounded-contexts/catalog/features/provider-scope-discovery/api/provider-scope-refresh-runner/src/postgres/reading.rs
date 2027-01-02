//! What a provider lists, all of it read before any is kept (`collectTargetOptions`).
use super::{Place, READING, Settings, Stop, get};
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
    postgres::{Error, Handler, append::now},
    signals,
};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    iter,
    sync::Arc,
    time::Duration,
};
use tokio::time::Instant;
use tokio_postgres::types::ToSql;

/// How long the English pages of one list may take. An option whose page is not read by
/// then has no alias, as one whose page cannot be read has none.
const ALIASES: Duration = Duration::from_secs(10);

/// The read of `createPgCatalogProviderOptionQueryCacheStore`, of options that may still
/// be used, and whether they are still fresh.
pub(super) const STORED: &str = "SELECT items_json, expires_at >= $2::text::timestamptz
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
         VALUES ($1, $2, $3, $4, $5, $6, $7, $11, $8::text::jsonb, $9, $12, $13,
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

/// The options of one query on their way to where they are stored.
pub struct Listed<'a> {
    pub cache_key: &'a str,
    pub provider_key: &'a str,
    pub profile_key: &'a str,
    pub profile_version: &'a str,
    pub unit_key: &'a str,
    pub query_kind: &'a str,
    pub language_code: &'a str,
    /// Empty where they are listed under nothing.
    pub parent_value: &'a str,
    /// The options as JSON, and how many there are.
    pub options: &'a str,
    pub count: i32,
    /// How many the provider says there are, and how many of them a page has.
    pub pages: Option<(i32, i32)>,
    pub fetched_at: &'a str,
}

/// `createCatalogProviderOptionQueryCacheRecord` and its write.
pub async fn store(handler: &Handler<'_>, listed: &Listed<'_>) -> Result<(), Error> {
    let store = handler.prepare(STORE).await?;
    let (total, size) = listed.pages.unzip();
    let params: [&(dyn ToSql + Sync); 13] = [
        &listed.cache_key,
        &listed.provider_key,
        &listed.profile_key,
        &listed.profile_version,
        &listed.unit_key,
        &listed.query_kind,
        &listed.language_code,
        &listed.options,
        &listed.count,
        &listed.fetched_at,
        &listed.parent_value,
        &total,
        &size,
    ];
    handler.execute(&store, &params).await.map(drop)
}

/// Two alerts read it: how many of a provider's questions failed, and how many only got
/// options stored earlier.
const QUESTIONS: &str = "chase_sets_catalog_integration_option_queries_total";
/// The incumbent reads a target's options in pages of so many (`DEFAULT_PAGE_LIMIT`), and
/// counts each.
const PAGE: usize = 50;

/// Where a page of options came from, as the metric says it: the cache's status, the source,
/// the result and whether it is degraded.
pub(super) type Came = (&'static str, &'static str, &'static str, bool);
pub(super) const LIVE: Came = ("bypass", "live", "success", false);
pub(super) const FRESH: Came = ("fresh", "cache", "success", false);
pub(super) const STALE: Came = ("stale", "cache", "success", true);
pub(super) const FAILED: Came = ("error", "none", "failure", true);

/// What a provider listed for one target.
pub struct Listing {
    pub target: Target,
    pub observations: Vec<Observation>,
}

/// Reads what every question asks for. One that cannot be answered fails them all, before
/// any list is kept.
pub async fn read(
    place: &mut impl Place,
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
            true => stored(place, &question).await,
            false => asked(place, &mut lists, &question).await,
        };
        let pages = match &answer {
            Ok((observations, is_fresh)) => pages(observations.len(), is_stored, *is_fresh),
            // Whoever holds the lease now asks again.
            Err(Stop::Database(Error::Drain | Error::Lease)) => Vec::new(),
            // The run fails all the same. Operators still pick from what was stored earlier.
            Err(_) if !is_stored => match stored(place, &question).await {
                Ok(_) => vec![STALE],
                Err(ends @ Stop::Database(Error::Drain | Error::Lease)) => return Err(ends),
                Err(_) => vec![FAILED],
            },
            Err(_) => vec![FAILED],
        };
        for (at, came) in pages.into_iter().enumerate() {
            signals::count(QUESTIONS, &counted(target, is_stored, at == 0, came));
        }
        let (observations, _) = answer?;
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

/// The pages the incumbent reads so many options in. Only the first has to be new, the others
/// come from what was stored with it.
pub(super) fn pages(options: usize, is_stored: bool, is_fresh: bool) -> Vec<Came> {
    let first = if is_stored { STALE } else { LIVE };
    let other = if is_fresh { FRESH } else { STALE };
    let others = options.div_ceil(PAGE).saturating_sub(1);
    iter::once(first)
        .chain(iter::repeat_n(other, others))
        .collect()
}

/// What a page adds to the host's metrics (`recordProviderOptionQuery`).
fn counted(
    target: &Target,
    is_stored: bool,
    is_first: bool,
    (status, source, result, is_degraded): Came,
) -> [(&'static str, &str); 9] {
    let flag = |is_so| if is_so { "true" } else { "false" };
    [
        ("context", "catalog"),
        ("provider", &target.provider_key),
        ("query_kind", &target.query_kind),
        ("cache_status", status),
        ("cache_source", source),
        ("result", result),
        ("degraded", flag(is_degraded)),
        ("cache_only", flag(is_stored)),
        ("force_refresh", flag(is_first)),
    ]
}

/// A target's options, and whether they are fresh.
type Answer = (Vec<Observation>, bool);

/// Asks a provider for a list and stores its options, which operators pick from too.
async fn asked(
    place: &mut impl Place,
    lists: &mut Lists<'_>,
    question: &Question,
) -> Result<Answer, Stop> {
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
    place
        .on(async |handler: &mut Handler<'_>| {
            let listed = Listed {
                cache_key: &key.hash(),
                provider_key: &key.provider_key,
                profile_key: &key.profile_key,
                profile_version: &key.profile_version,
                unit_key: &key.unit_key,
                query_kind: &key.query_kind,
                language_code: &key.language_code,
                parent_value: "",
                options: &options,
                count,
                pages: None,
                fetched_at: &fetched,
            };
            store(handler, &listed).await
        })
        .await?;
    Ok((observations, true))
}

/// The options stored earlier, where a provider may not be asked.
async fn stored(place: &mut impl Place, question: &Question) -> Result<Answer, Stop> {
    let (key, at) = (Key::of(question).hash(), now()?);
    let row = place
        .on(async |handler: &mut Handler<'_>| {
            let stored = handler.prepare(STORED).await?;
            let rows = handler.query(&stored, &[&key, &at]).await?;
            let read = |row| Ok((get::<Value>(row, 0)?, get::<bool>(row, 1)?));
            rows.first().map(read).transpose()
        })
        .await?;
    let target = question.target.clone();
    let read = move || {
        let (options, is_fresh) = row?;
        Some((observed(&target, options.as_array()?)?, is_fresh))
    };
    aside(read).await?.ok_or_else(|| {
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

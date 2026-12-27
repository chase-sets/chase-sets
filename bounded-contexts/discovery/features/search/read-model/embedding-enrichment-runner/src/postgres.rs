use crate::literal;
use chase_sets_discovery_search_projection::embedding::{self, Document, Source};
use chase_sets_discovery_voyage::{self as voyage, Embeddings, LONGEST_REQUEST, Settings, Voyage};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::postgres::{
    Handler,
    job::Schedule,
    steps::{Completion, Steps, run_steps_fenced},
    sweeps::Failed,
};
use serde_json::Value;
use std::{num::NonZeroU32, time::Duration};

const DISCOVERY: &str = "discovery";

/// Public so the host's registry reads its schedule.
pub struct Enrichment;

impl Enrichment {
    pub const SCHEDULE: Schedule = Schedule {
        name: "discovery.search-embedding-enrichment",
        target: DISCOVERY,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// No changed text is marked later in a pass than this.
const MARKING: Duration = Duration::from_secs(10);
/// A request is made only when it ends by then, however long Voyage takes.
const ASKING: Duration = Duration::from_secs(48);
/// No vector is stored later than this. One statement still ends before the pass does.
const STORING: Duration = Duration::from_secs(54);
const _: () = assert!(LONGEST_REQUEST.as_secs() < ASKING.as_secs());

/// How long the job waits after a batch it could not finish, which is the longest the
/// incumbent's worker waits, unless Voyage asked for more.
const RETRY: Duration = Duration::from_secs(30);
/// The most it waits because Voyage asked.
const LONGEST_RETRY: Duration = Duration::from_secs(3600);

/// `loadEmbeddingCandidates`, of what this job reads, from the first item.
pub(crate) const DIRTY: &str = "SELECT item.catalog_item_id,
            item.title_i18n,
            item.title,
            item.subtitle_i18n,
            item.subtitle,
            item.description_i18n,
            item.description,
            item.category_names,
            item.field_values_text,
            source.resolved_aliases,
            item.embedded_text_hash
     FROM discovery_search_items AS item
     LEFT JOIN discovery_search_catalog_items AS source
       ON source.catalog_item_id = item.catalog_item_id
     WHERE item.status = 'active'
       AND (item.embedding_updated_at IS NULL OR item.embedding_model IS DISTINCT FROM $1)
     ORDER BY item.catalog_item_id ASC
     LIMIT $2";
pub(crate) const MARK: &str = "UPDATE discovery_search_items
             SET embedded_text_hash = $2,
                 search_embedding = NULL,
                 embedding_model = NULL,
                 embedding_updated_at = NULL
             WHERE catalog_item_id = $1
               AND embedded_text_hash IS NOT DISTINCT FROM $3";
/// The search projection drops a vector when it changes the text, and the rebuild
/// carries one over by its hash, so the hash alone says whether this one still fits.
pub(crate) const STORE: &str = "UPDATE discovery_search_items
           SET search_embedding = $2::text::halfvec(1024),
               embedding_model = $3,
               embedding_updated_at = now()
           WHERE catalog_item_id = $1
             AND embedded_text_hash = $4
             AND (embedding_updated_at IS NULL OR embedding_model IS DISTINCT FROM $3)";

/// One leased pass of `discovery.search-embedding-enrichment`, which embeds one batch.
/// The host names the Voyage account (`chase_sets_discovery_voyage::keep`) before the
/// first.
///
/// Of the pass it returns, `due` counts the items it read, `ran` those Voyage answered
/// for and `acted` those whose vector it stored: an item whose text changed since, or
/// that another worker embedded, keeps what it has. `failed` names the model when
/// Voyage did not answer, or each item whose vector could not be stored. The tokens
/// Voyage charged for are `totalTokensAmount`.
pub async fn run_enrichment(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let voyage = voyage::kept().ok_or(Error::Session)?;
    run_steps_fenced(
        &Enrichment::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        async |steps: &mut Steps<'_>| enrich(steps, voyage).await,
    )
    .await
}

/// An item without a vector of this model for the text it has now.
struct Dirty {
    id: String,
    hash: Option<String>,
    document: Document,
}

/// `processNextBatch`. Every write is a transaction of its own on one row, so it waits
/// for the search projection's writes to that row and never holds one it wants.
async fn enrich(steps: &mut Steps<'_>, voyage: &Voyage) -> Result<Done, Error> {
    let settings = voyage.settings();
    let dirty = read(steps, settings).await?;
    let due = dirty.len() as u64;
    let prepared = mark(steps, dirty).await?;
    let none = JobPass::Ran {
        due,
        ran: 0,
        acted: 0,
    };
    if prepared.is_empty() || steps.elapsed() + settings.timeout > ASKING {
        return Ok(none.into());
    }
    let embeddings = match ask(steps, voyage, &prepared).await? {
        Ok(embeddings) => embeddings,
        Err(error) => {
            return Ok(Done {
                pass: none,
                failed: vec![Failed {
                    item: settings.model.clone(),
                    code: Some(code(error)),
                }],
                amounts: Vec::new(),
            });
        }
    };
    let (mut ran, mut acted, mut failed) = (0, 0, Vec::new());
    for (item, vector) in prepared.iter().zip(&embeddings.vectors) {
        if steps.elapsed() >= STORING {
            break;
        }
        let vector = literal(vector);
        // Voyage was paid for it, so it is stored even when the lease is lost.
        let stored = steps
            .settle(DISCOVERY, async |handler: &mut Handler<'_>| {
                let store = handler.prepare(STORE).await?;
                handler
                    .execute(
                        &store,
                        &[&item.id, &vector, &settings.model, &item.document.hash],
                    )
                    .await
            })
            .await;
        match stored {
            Ok(rows) => {
                ran += 1;
                acted += rows;
            }
            Err(Error::Drain) => return Err(Error::Drain),
            Err(error) => {
                steps.complete_as(Completion::AgainAfter(RETRY));
                let code = match error {
                    Error::Handler => "record-refused",
                    _ => "record-unavailable",
                };
                failed.push(Failed {
                    item: item.id.clone(),
                    code: Some(code.into()),
                });
            }
        }
    }
    Ok(Done {
        pass: JobPass::Ran { due, ran, acted },
        failed,
        amounts: vec![("totalTokensAmount", format!("{}.00", tokens(&embeddings)))],
    })
}

/// What the worker's log takes: twelve digits.
fn tokens(embeddings: &Embeddings) -> u64 {
    embeddings.tokens.min(999_999_999_999)
}

/// One batch of the items to embed, each with the text it has now
/// (`embeddingDocumentFromRow`).
async fn read(steps: &mut Steps<'_>, settings: &Settings) -> Result<Vec<Dirty>, Error> {
    let limit = i64::try_from(settings.batch).map_err(|_| Error::State)?;
    steps
        .on(DISCOVERY, async |handler: &mut Handler<'_>| {
            let dirty = handler.prepare(DIRTY).await?;
            let rows = handler.query(&dirty, &[&settings.model, &limit]).await?;
            let read = rows.iter().map(|row| {
                let text = |at: usize| match row.try_get::<_, Option<String>>(at) {
                    Ok(text) => Ok(text),
                    Err(_) => Err(Error::State),
                };
                let or_empty = |at| text(at).map(Option::unwrap_or_default);
                let json = |at: usize| match row.try_get::<_, Option<Value>>(at) {
                    Ok(value) => Ok(value.unwrap_or_default()),
                    Err(_) => Err(Error::State),
                };
                let categories = json(7)?;
                let categories = categories.as_array().into_iter().flatten();
                let document = embedding::document(&Source {
                    title_i18n: &json(1)?,
                    title: &or_empty(2)?,
                    subtitle_i18n: &json(3)?,
                    subtitle: &or_empty(4)?,
                    description_i18n: &json(5)?,
                    description: &or_empty(6)?,
                    categories: &categories.filter_map(Value::as_str).collect::<Vec<_>>(),
                    fields: &or_empty(8)?,
                    resolved_aliases: &json(9)?,
                });
                Ok(Dirty {
                    id: text(0)?.ok_or(Error::State)?,
                    hash: text(10)?,
                    document,
                })
            });
            read.collect()
        })
        .await
}

/// The items to ask for, each with the hash of the text that is sent on its row. One
/// that changed since it was read is left to a later pass.
async fn mark(steps: &mut Steps<'_>, dirty: Vec<Dirty>) -> Result<Vec<Dirty>, Error> {
    let mut prepared = Vec::with_capacity(dirty.len());
    for item in dirty {
        if item.hash.as_deref() != Some(&*item.document.hash) {
            if steps.elapsed() >= MARKING {
                continue;
            }
            let marked = steps
                .on(DISCOVERY, async |handler: &mut Handler<'_>| {
                    let mark = handler.prepare(MARK).await?;
                    handler
                        .execute(&mark, &[&item.id, &item.document.hash, &item.hash])
                        .await
                })
                .await?;
            if marked != 1 {
                continue;
            }
        }
        prepared.push(item);
    }
    Ok(prepared)
}

/// `requestBatchWithRetry`, with no transaction open. A failure that may pass is tried
/// again in this pass while there is time, and otherwise by the next one.
async fn ask(
    steps: &mut Steps<'_>,
    voyage: &Voyage,
    prepared: &[Dirty],
) -> Result<Result<Embeddings, voyage::Error>, Error> {
    let settings = voyage.settings();
    let texts: Vec<_> = prepared.iter().map(|i| i.document.text.as_str()).collect();
    let mut attempt = 1;
    loop {
        // Whoever holds the lease now asks for the same items.
        if !steps.active() {
            return Err(Error::Lease);
        }
        let error = match voyage.documents(&texts).await {
            Ok(embeddings) => return Ok(Ok(embeddings)),
            Err(error) => error,
        };
        let wait = settings.wait(attempt, error);
        let end = steps.elapsed().saturating_add(wait);
        let late = end.saturating_add(settings.timeout) > ASKING;
        // A wait longer than any backoff is for the schedule, not for this pass.
        let long = wait > settings.longest_backoff;
        if !error.passing() || attempt >= settings.attempts || long || late {
            let wait = wait.clamp(RETRY, LONGEST_RETRY);
            steps.complete_as(Completion::AgainAfter(wait));
            return Ok(Err(error));
        }
        tokio::time::sleep(wait).await;
        attempt += 1;
    }
}

/// Why Voyage did not answer, short and safe to log.
fn code(error: voyage::Error) -> String {
    match error {
        voyage::Error::Unreachable => "voyage-unreachable".into(),
        voyage::Error::Refused { status, .. } => format!("voyage-refused-{status}"),
        voyage::Error::Garbled | voyage::Error::Unreadable => "voyage-unreadable".into(),
    }
}

//! The two alias queues of `catalog.display-identity-recompute`.
use super::{
    CATALOG, Error, Handler, column,
    identities::NOW,
    queue::{Batch, Claim, Queue, Worked, common, execute},
    rows,
};
use crate::aliases::{Alias, RESOLVER_VERSION, Target, entries, group, payload, resolve};
use chase_sets_catalog_admin_item_runner::{Collation, identity::PUBLISHABLE};
use chase_sets_projection_runner::{
    js,
    postgres::{job::Write, steps::Steps},
};
use serde_json::{Map, Value};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use tokio_postgres::types::ToSql;

/// What an alias queue has of its own beside `Queue`.
pub(crate) struct AliasQueue {
    target: Target,
    queue: Queue,
    /// `claimNextAliasWork`.
    claim: &'static str,
    /// `aliases-resolved`.
    fact: &'static str,
    created: &'static str,
    /// Those that may be published.
    aliases: &'static str,
    /// `storeResolvedAliases`.
    clear: &'static str,
    store: &'static str,
}

/// `loadPublishedAliases`, and whether the stream created the target.
const PUBLISHED: &str = "SELECT
       MAX(stream_version)::bigint AS stream_version,
       COALESCE(BOOL_OR(event_type = 'catalog.catalog-item.draft-removed'), false) AS is_removed,
       COALESCE(BOOL_OR(event_type = $3), false) AS is_created,
       (SELECT jsonb_object_agg(fact.language_code, fact.resolved_alias_hash)
        FROM (
          SELECT DISTINCT ON (lower(payload->>'aliasLanguageCode'))
            lower(payload->>'aliasLanguageCode') AS language_code,
            payload->>'resolvedAliasHash' AS resolved_alias_hash
          FROM event_store_events
          WHERE stream_id = $1 AND event_type = $2
          ORDER BY lower(payload->>'aliasLanguageCode'), stream_version DESC
        ) AS fact) AS published_hashes
     FROM event_store_events
     WHERE stream_id = $1";
/// `countCatalogItemsForAliasText` of each text, against `BROAD_ALIAS_FANOUT_THRESHOLD`.
const BROAD: &str = "SELECT asked.place FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS asked (normalized, language, place)
     WHERE (
       SELECT COUNT(DISTINCT catalog_item_id)
       FROM catalog_item_aliases
       WHERE normalized_alias_text = asked.normalized
         AND alias_language_code = asked.language
         AND review_status = ANY($3::text[])
     ) >= 2";

macro_rules! alias_queue {
    ($target:expr, $work:literal, $id:literal, $aliases:literal, $resolved:literal, $kind:literal, $stream:literal) => {{
        const COMMON: [&str; 2] = common!($work, $id);
        AliasQueue {
            target: $target,
            queue: Queue {
                stream: $stream,
                hold: COMMON[0],
                complete: concat!(
                    "UPDATE ",
                    $work,
                    "
     SET status = 'completed', updated_at = now(), completed_at = now()
     WHERE ",
                    $id,
                    " = $1 AND status = 'running' AND updated_at = $2::text::timestamptz"
                ),
                postpone: concat!(
                    "UPDATE ",
                    $work,
                    "
     SET status = 'pending',
       attempts = GREATEST(attempts - 1, 0),
       available_at = now() + interval '1 minute',
       updated_at = now()
     WHERE ",
                    $id,
                    " = $1 AND status = 'running' AND updated_at = $2::text::timestamptz"
                ),
                fail: COMMON[1],
            },
            claim: concat!(
                "UPDATE ",
                $work,
                "
     SET status = 'running', attempts = attempts + 1, updated_at = now(), completed_at = NULL
     WHERE ",
                $id,
                " = (
       SELECT ",
                $id,
                "
       FROM ",
                $work,
                "
       WHERE (status = 'pending' AND available_at <= now())
          OR (status = 'running' AND updated_at <= now() - interval '15 minutes')
       ORDER BY available_at ASC, ",
                $id,
                " ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING ",
                $id,
                " AS target_id, updated_at::text AS claimed_at, last_error"
            ),
            fact: concat!("catalog.", $kind, ".aliases-resolved"),
            created: concat!("catalog.", $kind, ".created"),
            aliases: concat!(
                "SELECT alias_hash, alias_text, normalized_alias_text, alias_language_code, alias_type,
       confidence, provider_key, source_category
     FROM ",
                $aliases,
                "
     WHERE ",
                $id,
                " = $1 AND review_status = ANY($2::text[])
     ORDER BY alias_type ASC, normalized_alias_text ASC"
            ),
            clear: concat!(
                "DELETE FROM ",
                $resolved,
                " WHERE ",
                $id,
                " = $1 AND alias_language_code <> ALL($2::text[])"
            ),
            store: concat!(
                "INSERT INTO ",
                $resolved,
                " (
         ",
                $id,
                ",
         alias_language_code,
         aliases,
         resolved_alias_hash,
         resolver_version,
         resolved_at,
         updated_at
       ) VALUES ($1, $2, $3::text::jsonb, $4, $5, $6::text::timestamptz, $6::text::timestamptz)
       ON CONFLICT (",
                $id,
                ", alias_language_code) DO UPDATE SET
         aliases = EXCLUDED.aliases,
         resolved_alias_hash = EXCLUDED.resolved_alias_hash,
         resolver_version = EXCLUDED.resolver_version,
         resolved_at = EXCLUDED.resolved_at,
         updated_at = EXCLUDED.updated_at"
            ),
        }
    }};
}

pub(crate) const ITEMS: AliasQueue = alias_queue!(
    Target::Item,
    "catalog_item_alias_recompute_work",
    "catalog_item_id",
    "catalog_item_aliases",
    "catalog_item_resolved_aliases",
    "catalog-item",
    "catalog.item-"
);
pub(crate) const RECORDS: AliasQueue = alias_queue!(
    Target::Record,
    "catalog_reference_record_alias_recompute_work",
    "reference_record_id",
    "catalog_reference_record_aliases",
    "catalog_reference_record_resolved_aliases",
    "reference-record",
    "catalog.reference-record-"
);

impl AliasQueue {
    /// `processAliasRecomputeBatch`.
    pub(crate) async fn batch(
        &self,
        steps: &mut Steps<'_>,
        limit: u64,
        turn: Duration,
        collation: Collation,
    ) -> Result<Batch, Error> {
        let started = Instant::now();
        let mut batch = Batch::default();
        while batch.selected < limit && started.elapsed() < turn {
            let claiming = async |handler: &mut Handler<'_>| self.claimed(handler).await;
            let Some(claim) = steps.on(CATALOG, claiming).await? else {
                break;
            };
            let mut version = None;
            let working = async |handler: &mut Handler<'_>| {
                self.work(handler, &claim, collation, &mut version).await
            };
            let worked = steps.on(CATALOG, working).await;
            let ended = self.queue.end(steps, &mut batch, &claim, worked, version);
            ended.await?;
        }
        Ok(batch)
    }

    async fn claimed(&self, handler: &Handler<'_>) -> Result<Option<Claim>, Error> {
        let claimed = rows(handler, self.claim, &[]).await?;
        let Some(row) = claimed.first() else {
            return Ok(None);
        };
        Ok(Some(Claim {
            id: column(row, "target_id")?,
            at: column(row, "claimed_at")?,
            error: column(row, "last_error")?,
            // It is put back as often as its stream moves.
            postponements: 0,
        }))
    }

    /// Stores a target's aliases, publishes each language whose last fact says something
    /// else, and closes the claim, all together or not at all.
    async fn work(
        &self,
        handler: &mut Handler<'_>,
        claim: &Claim,
        collation: Collation,
        version: &mut Option<i64>,
    ) -> Result<Worked, Error> {
        let stream = format!("{}{}", self.queue.stream, claim.id);
        // Before the aliases: one that changes in between is only published early, and its
        // own work finds nothing left to do.
        let named: [&(dyn ToSql + Sync); 3] = [&stream, &self.fact, &self.created];
        let found = rows(handler, PUBLISHED, &named).await?;
        let row = found.first().ok_or(Error::State)?;
        let at: Option<i64> = column(row, "stream_version")?;
        let at = match at {
            Some(at) if !column::<bool>(row, "is_removed")? => at,
            _ if !self.queue.holds(handler, claim).await? => return Ok(Worked::Lost),
            _ => {
                self.queue.complete(handler, claim).await?;
                return Ok(Worked::Missing);
            }
        };
        *version = Some(at);
        let hashes: Map<String, Value> = match column(row, "published_hashes")? {
            None => Map::new(),
            Some(Value::Object(hashes)) => hashes,
            Some(_) => return Err(Error::State),
        };
        let is_created: bool = column(row, "is_created")?;
        let aliases = self.aliases(handler, &claim.id).await?;
        let resolved = resolve(self.target, &claim.id, aliases, hashes.keys(), collation);
        if !self.queue.holds(handler, claim).await? {
            return Ok(Worked::Lost);
        }
        let now = rows(handler, NOW, &[]).await?;
        let now: String = column(now.first().ok_or(Error::State)?, "now")?;
        let due = resolved.iter().filter(|fact| {
            let last = hashes.get(&fact.language).and_then(Value::as_str);
            last != Some(&fact.hash)
        });
        let mut events = Vec::new();
        for fact in due {
            if !is_created {
                let why = match self.target {
                    Target::Item => "Catalog item must be created first.",
                    Target::Record => "Reference record must be created first.",
                };
                return Ok(Worked::Refused(why.into()));
            }
            match payload(self.target, &claim.id, fact, &now, collation) {
                Ok(payload) => events.push((self.fact, payload)),
                Err(why) => return Ok(Worked::Refused(why.into())),
            }
        }
        let languages: Vec<&str> = resolved.iter().map(|fact| fact.language.as_str()).collect();
        execute(handler, self.clear, &[&claim.id, &languages]).await?;
        for fact in &resolved {
            let kept = js::stringify(&entries(&fact.aliases));
            let stored: [&(dyn ToSql + Sync); 6] = [
                &claim.id,
                &fact.language,
                &kept,
                &fact.hash,
                &RESOLVER_VERSION,
                &now,
            ];
            execute(handler, self.store, &stored).await?;
        }
        self.queue.complete(handler, claim).await?;
        let write = Write {
            stream,
            length: usize::try_from(at).map_err(|_| Error::State)?,
            events,
        };
        Ok(if handler.append_as_system(vec![write]).await? {
            Worked::Published
        } else {
            Worked::Unchanged
        })
    }

    /// The target's publishable aliases, in the incumbent's order.
    async fn aliases(&self, handler: &Handler<'_>, id: &str) -> Result<Vec<Alias>, Error> {
        let publishable = &PUBLISHABLE[..];
        let found = rows(handler, self.aliases, &[&id, &publishable]).await?;
        let read = |row| {
            Ok(Alias {
                hash: column(row, "alias_hash")?,
                text: column(row, "alias_text")?,
                normalized: column(row, "normalized_alias_text")?,
                language: column(row, "alias_language_code")?,
                kind: column(row, "alias_type")?,
                confidence: column(row, "confidence")?,
                provider: column(row, "provider_key")?,
                source: column(row, "source_category")?,
                is_broad: false,
            })
        };
        let mut aliases = found
            .iter()
            .map(read)
            .collect::<Result<Vec<Alias>, Error>>()?;
        // `broadFlagsByAliasText`: counted once for each text and language, in the
        // language's first spelling.
        let key = |alias: &Alias| (alias.normalized.clone(), group(&alias.language));
        let mut places: HashMap<(String, String), i64> = HashMap::new();
        let (mut texts, mut languages) = (Vec::new(), Vec::new());
        for alias in &aliases {
            places.entry(key(alias)).or_insert_with(|| {
                texts.push(alias.normalized.clone());
                languages.push(alias.language.clone());
                texts.len() as i64
            });
        }
        let broad = rows(handler, BROAD, &[&texts, &languages, &publishable]).await?;
        let broad = broad.iter().map(|row| column(row, "place"));
        let broad = broad.collect::<Result<Vec<i64>, _>>()?;
        for alias in &mut aliases {
            alias.is_broad = broad.contains(&places[&key(alias)]);
        }
        Ok(aliases)
    }
}

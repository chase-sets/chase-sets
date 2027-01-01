//! What the promotion of one observation by itself reads and keeps besides: the row of the
//! observation, the other names it found, and the pictures of its Item.
use super::{Catalog, Context, Error, Fault, Handler, ToSql, get};
use crate::promotion::{
    aliases::{self, Alias, ITEM, Name},
    apply::alone::{self, Observation},
    list,
    profile::Version,
    source::{Promotion, Revision},
};
use chase_sets_catalog_admin_item_runner::identity;
use serde_json::Value;
use std::{collections::HashMap, sync::Arc};
use tokio_postgres::Row;

/// `getSourceObservationDetail`. Of what the provider sent it tells only what `is_worked_out` asks.
pub const OBSERVATION: &str = r#"SELECT observation_id, provider_key, external_key, language_code, normalized, status,
            promoted_catalog_item_id, promoted_reference_record_id,
            to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            source_profile_key, source_profile_version, source_mapping_fingerprint,
            source_record_hash,
            CASE WHEN normalized->>'kind' = 'pokemon-card' AND source_payload->'localId' IS NOT NULL
                THEN jsonb_build_object('localId', source_payload->'localId',
                    'image', source_payload->'image')
            END
     FROM catalog_source_observations
     WHERE observation_id = $1"#;
const CONTRACT: &str = "SELECT executable_mapping_contract_json
     FROM catalog_provider_integration_profile_versions
     WHERE provider_key = $1 AND profile_key = $2 AND profile_version = $3";
/// `findStoredProductAssetSetBySourceHash`
const PICTURES: &str = "SELECT product_asset_sets FROM catalog_items WHERE catalog_item_id = $1";

/// `listCandidatesForObservation`: what was decided about a name counts for as long as what it
/// rests on is the same.
const ALIASES: &str = "SELECT candidate.target_kind, candidate.target_key, candidate.alias_text,
            candidate.alias_language_code, candidate.source_language_code, candidate.alias_type,
            candidate.confidence, candidate.provider_key, candidate.observation_id,
            candidate.source_category, candidate.source_profile_key,
            candidate.source_profile_version, candidate.mapping_fingerprint, candidate.evidence,
            CASE WHEN COALESCE(item.alias_hash, reference.alias_hash) IS NULL
                    THEN candidate.review_status
                WHEN candidate.evidence = COALESCE(item.evidence, reference.evidence)
                    AND candidate.confidence = COALESCE(item.confidence, reference.confidence)
                    AND candidate.source_language_code IS NOT DISTINCT FROM
                        COALESCE(item.source_language_code, reference.source_language_code)
                    THEN COALESCE(item.review_status, reference.review_status)
                ELSE 'pending' END
     FROM catalog_source_observation_alias_candidates candidate
     LEFT JOIN catalog_item_aliases item ON item.alias_hash = candidate.alias_hash
     LEFT JOIN catalog_reference_record_aliases reference
         ON reference.alias_hash = candidate.alias_hash
     WHERE candidate.observation_id = $1
     ORDER BY candidate.first_observed_at DESC, candidate.alias_hash ASC
     LIMIT 1000";
const OF_ITEM: &str = "SELECT alias_hash FROM catalog_item_aliases
     WHERE catalog_item_id = $1 AND review_status IN ('accepted', 'auto-accepted')";
/// `listPublishableCatalogItemAliases`
const NAMES: &str =
    "SELECT alias_hash, source_category, review_status, alias_text, normalized_alias_text,
            alias_language_code, alias_type, confidence
     FROM catalog_item_aliases
     WHERE catalog_item_id = $1 AND review_status IN ('accepted', 'auto-accepted')
     ORDER BY alias_type ASC, normalized_alias_text ASC";
const OF_RECORD: &str = "SELECT alias_hash FROM catalog_reference_record_aliases
     WHERE reference_record_id = $1 AND review_status IN ('accepted', 'auto-accepted')";
/// The first statement of `upsertSourceObservationAliasCandidates`.
const TARGET: &str = "SELECT target_id FROM catalog_source_observation_alias_candidates
     WHERE target_id IS NOT NULL AND observation_id = $1
       AND target_kind = $2 AND target_key = $3 AND normalized_alias_text = $4
       AND alias_language_code = $5 AND alias_type = $6 AND provider_key = $7
       AND source_category = $8
     ORDER BY alias_hash LIMIT 1";
/// The same for all names of some observations.
const TARGETS: &str = "SELECT observation_id, target_kind, target_key, normalized_alias_text,
         alias_language_code, alias_type, provider_key, source_category, target_id
     FROM catalog_source_observation_alias_candidates
     WHERE target_id IS NOT NULL AND observation_id = ANY($1)
     ORDER BY alias_hash";
/// Its second one.
const KEEP: &str = "WITH reconciled AS (
         DELETE FROM catalog_source_observation_alias_candidates
         WHERE alias_hash = $20 AND alias_hash <> $1 AND target_id IS NULL
           AND observation_id IS NOT DISTINCT FROM $13
         RETURNING first_observed_at
     )
     INSERT INTO catalog_source_observation_alias_candidates (
         alias_hash, target_kind, target_id, target_key, alias_text, normalized_alias_text,
         alias_language_code, source_language_code, alias_type, confidence, review_status,
         provider_key, observation_id, source_category, source_profile_key,
         source_profile_version, mapping_fingerprint, evidence, first_observed_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
         COALESCE((SELECT MIN(first_observed_at) FROM reconciled), $19::text::timestamptz),
         $19::text::timestamptz)
     ON CONFLICT (alias_hash) DO UPDATE SET
         target_id = EXCLUDED.target_id,
         first_observed_at = LEAST(
             catalog_source_observation_alias_candidates.first_observed_at,
             EXCLUDED.first_observed_at),
         alias_text = EXCLUDED.alias_text,
         source_language_code = EXCLUDED.source_language_code,
         confidence = EXCLUDED.confidence,
         review_status = EXCLUDED.review_status,
         observation_id = EXCLUDED.observation_id,
         source_profile_key = EXCLUDED.source_profile_key,
         source_profile_version = EXCLUDED.source_profile_version,
         mapping_fingerprint = EXCLUDED.mapping_fingerprint,
         evidence = EXCLUDED.evidence,
         updated_at = EXCLUDED.updated_at";

/// A row of `OBSERVATION`.
pub fn observation(row: &Row) -> Result<Observation, Error> {
    let facts: Value = get(row, 4)?;
    let marker = |at| Ok::<_, Error>(get::<Option<String>>(row, at)?.unwrap_or_default());
    let row_of = Revision {
        id: get(row, 0)?,
        provider: get(row, 1)?,
        external: get(row, 2)?,
        language: get(row, 3)?,
        normalized: Some(Arc::new(facts)),
        status: get(row, 5)?,
        item: get(row, 6)?,
        observed_at: get(row, 8)?,
        profile: marker(9)?,
        profile_version: marker(10)?,
        mapping_fingerprint: marker(11)?,
        hash: get(row, 12)?,
        payload: get::<Option<Value>>(row, 13)?.unwrap_or_default(),
        // No step that begins with the row asks for these.
        run: None,
        promotion: Promotion::default(),
    };
    Ok(Observation {
        row: row_of,
        record: get(row, 7)?,
    })
}

fn alias(row: &Row) -> Result<Alias, Error> {
    Ok(Alias {
        kind: get(row, 0)?,
        key: get(row, 1)?,
        text: get(row, 2)?,
        language: get(row, 3)?,
        source_language: get(row, 4)?,
        of: get(row, 5)?,
        confidence: get(row, 6)?,
        provider: get(row, 7)?,
        observation: get(row, 8)?,
        category: get(row, 9)?,
        profile: get(row, 10)?,
        version: get(row, 11)?,
        fingerprint: get(row, 12)?,
        evidence: get(row, 13)?,
        review: get(row, 14)?,
        ..Alias::default()
    })
}

/// `upsertSourceObservationAliasCandidates` of the names that observations were found to have, in
/// that order and in the transaction of `handler`.
pub async fn keep_aliases(
    handler: &mut Handler<'_>,
    context: &Context,
    found: Vec<Alias>,
    observed_at: &str,
) -> Result<(), Error> {
    let of: Vec<&str> = found
        .iter()
        .filter_map(|of| of.observation.as_deref())
        .collect();
    let mut targets = HashMap::new();
    for row in handler.rows(TARGETS, &[&of]).await? {
        let alias = Alias {
            kind: get(&row, 1)?,
            key: get(&row, 2)?,
            normalized: get(&row, 3)?,
            language: get(&row, 4)?,
            of: get(&row, 5)?,
            provider: get(&row, 6)?,
            category: get(&row, 7)?,
            ..Alias::default()
        };
        let place = (get(&row, 0)?, alias.hashed(None));
        targets.entry(place).or_insert(get(&row, 8)?);
    }
    let kept = aliases::kept(found, &targets).map_err(|_| Error::State)?;
    let mut catalog = Catalog { handler, context };
    for (alias, before) in kept {
        let stored = aliases::Rows::keep(&mut catalog, &alias, &before, observed_at).await;
        stored.map_err(|fault| match fault {
            Fault::Store(error) => error,
            Fault::Refused(_) => Error::State,
        })?;
    }
    Ok(())
}

impl aliases::Rows for Catalog<'_, '_> {
    async fn aliases(&mut self, observation: &str) -> Result<Vec<Alias>, Fault> {
        let rows = self.handler.rows(ALIASES, &[&observation]).await?;
        let aliases: Result<_, Error> = rows.iter().map(alias).collect();
        Ok(aliases?)
    }

    async fn published(&mut self, kind: &str, id: &str) -> Result<Vec<String>, Fault> {
        let sql = if kind == ITEM { OF_ITEM } else { OF_RECORD };
        self.ids(sql, &[&id]).await
    }

    async fn names(&mut self, item: &str) -> Result<Vec<Name>, Fault> {
        let rows = self.handler.rows(NAMES, &[&item]).await?;
        let read = |row| {
            Ok(Name {
                hash: get(row, 0)?,
                category: get(row, 1)?,
                review: get(row, 2)?,
                alias: identity::Alias {
                    text: get(row, 3)?,
                    normalized: get(row, 4)?,
                    language: get(row, 5)?,
                    kind: get(row, 6)?,
                    confidence: get(row, 7)?,
                },
            })
        };
        let names: Result<_, Error> = rows.iter().map(read).collect();
        Ok(names?)
    }

    async fn target(&mut self, alias: &Alias) -> Result<Option<String>, Fault> {
        let Alias {
            observation,
            kind,
            key,
            normalized,
            language,
            of,
            provider,
            category,
            ..
        } = alias;
        let binds: [&(dyn ToSql + Sync); 8] = [
            observation,
            kind,
            key,
            normalized,
            language,
            of,
            provider,
            category,
        ];
        let found = self.ids(TARGET, &binds).await?;
        Ok(found.into_iter().next())
    }

    async fn keep(&mut self, alias: &Alias, before: &str, now: &str) -> Result<(), Fault> {
        let binds: [&(dyn ToSql + Sync); 20] = [
            &alias.hash,
            &alias.kind,
            &alias.id,
            &alias.key,
            &alias.text,
            &alias.normalized,
            &alias.language,
            &alias.source_language,
            &alias.of,
            &alias.confidence,
            &alias.review,
            &alias.provider,
            &alias.observation,
            &alias.category,
            &alias.profile,
            &alias.version,
            &alias.fingerprint,
            &alias.evidence,
            &now,
            &before,
        ];
        self.handler.run(KEEP, &binds).await?;
        Ok(())
    }
}

impl alone::Rows for Catalog<'_, '_> {
    async fn observation(&mut self, id: &str) -> Result<Option<Observation>, Fault> {
        let rows = self.handler.rows(OBSERVATION, &[&id]).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        Ok(Some(observation(row)?))
    }

    async fn contract(&mut self, of: &Version) -> Result<Value, Fault> {
        let binds: [&(dyn ToSql + Sync); 3] = [&of.provider, &of.key, &of.version];
        let rows = self.handler.rows(CONTRACT, &binds).await?;
        let contract = rows.first().map(|row| get::<Option<Value>>(row, 0));
        Ok(contract.transpose()?.flatten().unwrap_or_default())
    }

    async fn pictures(&mut self, item: &str) -> Result<Vec<Value>, Fault> {
        let rows = self.handler.rows(PICTURES, &[&item]).await?;
        let sets = rows.first().map(|row| get::<Option<Value>>(row, 0));
        let sets = serde_json::json!({ "sets": sets.transpose()?.flatten() });
        let own = list(&sets, "sets").iter();
        Ok(own
            .filter(|set| set["kind"] == "product-image")
            .cloned()
            .collect())
    }
}

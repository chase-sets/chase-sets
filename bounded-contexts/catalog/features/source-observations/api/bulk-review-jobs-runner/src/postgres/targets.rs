//! What names the target of a promotion, as Catalog's database has it: whole streams without what
//! a provider sent, and the streams that name a key. Whoever asks says on which connection.
use super::{PAGE, get};
use crate::{
    candidate,
    promotion::{
        By, Correction, Entry, Refusal,
        discovery::{MOST, SPENT},
        keys::{Key, Pair},
    },
};
use chase_sets_projection_runner::postgres::Error;
use serde_json::{Value, json};
use std::sync::LazyLock;
use tokio_postgres::{
    Row,
    types::{ToSql, Type},
};

#[cfg(test)]
mod tests;

/// `promotionProfileAuthorityLock`: nobody changes how a provider is read until the append is stored.
pub const HOLD: &str = "LOCK TABLE catalog_provider_integration_profile_versions IN SHARE MODE";

/// Catalog's database.
#[expect(async_fn_in_trait, reason = "each caller knows its own future")]
pub trait Asks {
    type Error: From<Refusal> + From<Error>;

    async fn ask(
        &mut self,
        sql: &'static str,
        binds: &[(&(dyn ToSql + Sync), Type)],
    ) -> Result<Vec<Row>, Self::Error>;
}

/// What a provider sent stays in the database until it is asked for.
const STREAM: &str = "SELECT stream_version, event_type,
            CASE event_type
                WHEN 'catalog.source-observation.source-payload-chunk-recorded'
                    THEN '{}'::jsonb
                ELSE payload END,
            metadata->>'correctedByCandidateId',
            ARRAY[metadata->>'rarityFromEnglishObservationId',
                  metadata->>'rarityFromEnglishExternalKey',
                  metadata->>'rarityFromEnglishRecordHash'],
            jsonb_typeof(metadata) IS DISTINCT FROM 'object'
                AND jsonb_typeof(metadata) IS DISTINCT FROM 'null',
            global_position, metadata->>'promotedFromObservationId'
     FROM event_store_events
     WHERE stream_id = $1 AND stream_version >= $2
     ORDER BY stream_version
     LIMIT $3";

/// `promotionReferenceTrimCharacters`
const TRIMMED: &str = "\u{9}\u{a}\u{b}\u{c}\u{d}\u{20}\u{a0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
/// `promotionReferencePredicates`
const OF_ITEMS: &str = "stream_id LIKE 'catalog.item-%' AND event_type IN ('catalog.catalog-item.external-catalog-item-reference-linked', 'catalog.catalog-item.external-catalog-item-reference-unlinked')";
const OF_PRODUCTS: &str = "stream_id LIKE 'catalog.item-%' AND event_type IN ('catalog.catalog-item.external-product-reference-linked', 'catalog.catalog-item.external-product-reference-unlinked')";
const OF_SOURCES: &str = "stream_id LIKE 'catalog.source-observation-%' AND event_type IN ('catalog.source-observation.recorded', 'catalog.source-observation.changed', 'catalog.source-observation.refreshed')";
/// `promotionReferenceExpressions`: as the indexes have them, or no index is used.
const PROVIDER: &str =
    "catalog_promotion_reference_text_v1(payload->>'providerKey') COLLATE \"C\" = $1";
const EXTERNAL: &str =
    "catalog_promotion_reference_text_v1(payload->>'externalKey') COLLATE \"C\" = $2";

/// `locatePromotionReferenceStreams` of one of its searches. Its last bind is the stream
/// it goes on after.
fn located(predicate: &str, matches: &str, binds: u8) -> String {
    let after = binds + 1;
    format!(
        "SELECT DISTINCT stream_id FROM event_store_events WHERE {predicate} AND {matches}
         AND stream_id > ${after} ORDER BY stream_id LIMIT 500"
    )
}

static ITEMS: LazyLock<String> =
    LazyLock::new(|| located(OF_ITEMS, &format!("{PROVIDER} AND {EXTERNAL}"), 2));
/// The streams of Items that name one of these keys (`$2`), each with its last event that does. A key is
/// looked up by itself: with one condition over all of them PostgreSQL may read every link there is.
pub static HOLDERS: LazyLock<String> = LazyLock::new(|| {
    let own = EXTERNAL.replace("$2", "asked.external_key");
    format!(
        "SELECT asked.external_key, held.stream_id, held.event_type
       FROM unnest($2::text[]) AS asked (external_key)
      CROSS JOIN LATERAL (
        SELECT DISTINCT ON (stream_id) stream_id, event_type
          FROM event_store_events
         WHERE {OF_ITEMS} AND {PROVIDER} AND {own}
         ORDER BY stream_id, stream_version DESC
      ) held"
    )
});
static PRODUCTS: LazyLock<String> =
    LazyLock::new(|| located(OF_PRODUCTS, &format!("{PROVIDER} AND {EXTERNAL}"), 2));
static SOURCES: LazyLock<String> = LazyLock::new(|| {
    let pairs = "catalog_promotion_reference_pairs_v1(payload->'normalized') @> $1";
    located(OF_SOURCES, pairs, 1)
});
static LINKS: LazyLock<String> = LazyLock::new(|| {
    let link = format!(
        "catalog_promotion_reference_text_v1((payload->>'languageCode') || ':' || btrim(payload->>'externalKey', '{TRIMMED}')) COLLATE \"C\" = $2"
    );
    located(OF_SOURCES, &format!("{PROVIDER} AND {link}"), 2)
});

/// The two functions the indexes are made with: what each takes and gives, and the SHA-256
/// of its body.
const FUNCTIONS: [(&str, &str, &str); 2] = [
    (
        "catalog_promotion_reference_text_v1",
        "text",
        "b8952e3f6a43d500fc504bdc4a0615b3f70be4163840bab19db4ae01e8a80a62",
    ),
    (
        "catalog_promotion_reference_pairs_v1",
        "jsonb",
        "b8e05dc7f826325636507dc8cc4e71664f53132015642e440735bc1fee68a7e2",
    ),
];
/// `promotionReferenceFunctionMarker`
const MARKER: &str = "catalog-promotion-reference v1; unicode 17.0; casing-data sha256 1821ebd60005bc3eab46dd1e0f2120749acb977bcd872c511296c4844c01ee9c";
/// `promotionReferenceIndexes`, each with the SHA-256 of its definition.
const INDEXES: [(&str, &str); 4] = [
    (
        "catalog_promotion_item_reference_v1_idx",
        "1d8ffc15578b0f42213b68b465983e55b8c784c85b5e60c233a733b0af168bf9",
    ),
    (
        "catalog_promotion_product_reference_v1_idx",
        "36a44d2587542b955ac0ff6951f8d62c733c7a697bb235f8124898fc37afd4ff",
    ),
    (
        "catalog_promotion_source_reference_pairs_v1_idx",
        "500e746fce292a65c09b116d340c9dd9d0c3ac8c0470685b9d919c4cde2cb8c4",
    ),
    (
        "catalog_promotion_source_link_v1_idx",
        "79badef11decf3cfce5fe8b34d24f5ce83c9facfb4af5acd81c186d05233f849",
    ),
];
const ENVIRONMENT: &str = "SELECT current_setting('server_encoding') = 'UTF8' AND EXISTS (
         SELECT FROM pg_collation
         WHERE oid = '\"C\"'::regcollation AND collprovider = 'c'
           AND collversion IS NULL AND pg_collation_actual_version(oid) IS NULL)";
const FUNCTION: &str = "SELECT encode(sha256(convert_to(p.prosrc, 'UTF8')), 'hex') = $3
            AND p.provolatile = 'i' AND p.proisstrict AND p.proparallel = 's'
            AND NOT p.prosecdef AND l.lanname = 'plpgsql'
            AND p.prorettype = to_regtype($2)
            AND p.proconfig = ARRAY['search_path=pg_catalog, public'],
            obj_description(p.oid, 'pg_proc')
     FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
     WHERE p.oid = to_regprocedure($1)";
const INDEX: &str = "SELECT i.indisvalid, i.indisready, NOT i.indisunique
            AND encode(sha256(convert_to(
                substring(pg_get_indexdef(i.indexrelid) FROM 'USING .*'), 'UTF8')), 'hex') = $2
     FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE i.indrelid = to_regclass('event_store_events') AND c.relname = $1";

/// `assertContiguousPage`: what it says of the event at `at` of a page that begins with version
/// `from`, if that is not the version it has.
fn gap(stream: &str, from: i64, at: i64, version: i64) -> Option<Refusal> {
    let expected = from + at;
    let words = match at {
        _ if version == expected => return None,
        0 => format!(
            "Event stream '{stream}' returned stream version {version}; inclusive read expected {expected}."
        ),
        _ => format!(
            "Event stream '{stream}' returned non-contiguous stream versions {} then {version}; expected {expected}.",
            expected - 1
        ),
    };
    Some(Refusal::plain(words))
}

/// A whole stream.
pub async fn stream<A: Asks>(db: &mut A, stream: &str) -> Result<Vec<Entry>, A::Error> {
    let mut history = Vec::new();
    loop {
        let from = i64::try_from(history.len()).map_err(|_| Error::State)? + 1;
        let binds: [(&(dyn ToSql + Sync), Type); 3] = [
            (&stream, Type::TEXT),
            (&from, Type::INT8),
            (&PAGE, Type::INT8),
        ];
        let rows = db.ask(STREAM, &binds).await?;
        for (at, row) in (0..).zip(&rows) {
            if let Some(refusal) = gap(stream, from, at, get(row, 0)?) {
                return Err(refusal.into());
            }
            let payload: Value = get(row, 2)?;
            if !payload.is_object() || get(row, 5)? {
                return Err(Refusal::plain(candidate::FAILED).into());
            }
            let candidate: Option<String> = get(row, 3)?;
            let english: Vec<Option<String>> = get(row, 4)?;
            let english: Option<Vec<String>> = english.into_iter().collect();
            let by = match candidate {
                Some(candidate) => Some(By::Candidate(Correction {
                    candidate,
                    english: english.and_then(|english| english.try_into().ok()),
                })),
                None => get::<Option<String>>(row, 7)?.map(By::Observation),
            };
            history.push(Entry {
                kind: get(row, 1)?,
                payload,
                by,
                at: Some(get(row, 6)?),
            });
        }
        if (rows.len() as i64) < PAGE {
            return Ok(history);
        }
    }
}

/// `locatePromotionReferenceStreams`: the streams of the Items and the records that name a key,
/// in the order of the index.
pub async fn locate<A: Asks>(db: &mut A, key: &Key) -> Result<Vec<String>, A::Error> {
    let (Key::Item(pair) | Key::Product(pair)) = key.canonical()? else {
        return Ok(Vec::new());
    };
    let is_item = matches!(key, Key::Item(_));
    let (own, member) = match is_item {
        true => (ITEMS.as_str(), "externalCatalogItemReferences"),
        false => (PRODUCTS.as_str(), "externalProductReferences"),
    };
    let Pair { provider, external } = &pair;
    let texts = [(provider as _, Type::TEXT), (external as _, Type::TEXT)];
    let mut found = Vec::new();
    search(db, own, &texts, &mut found).await?;
    let pairs = json!({ member: [{ "providerKey": provider, "externalKey": external }] });
    search(db, &SOURCES, &[(&pairs, Type::JSONB)], &mut found).await?;
    if !is_item {
        search(db, &LINKS, &texts, &mut found).await?;
    }
    Ok(found)
}

/// Adds the streams one search finds, page by page.
async fn search<A: Asks>(
    db: &mut A,
    sql: &'static str,
    binds: &[(&(dyn ToSql + Sync), Type)],
    found: &mut Vec<String>,
) -> Result<(), A::Error> {
    let mut after = String::new();
    loop {
        let mut all = binds.to_vec();
        all.push((&after, Type::TEXT));
        let rows = db.ask(sql, &all).await?;
        let page: Result<Vec<String>, Error> = rows.iter().map(|row| get(row, 0)).collect();
        let page = page?;
        let is_last = page.len() < 500;
        if let Some(last) = page.last() {
            after.clone_from(last);
        }
        for stream in page {
            if !found.contains(&stream) {
                found.push(stream);
            }
            if found.len() > MOST {
                return Err(Refusal::from(SPENT).into());
            }
        }
        if is_last {
            return Ok(());
        }
    }
}

/// `requirePromotionTargetIndexes`. What the installed functions and indexes say of themselves
/// is compared by its hash.
pub async fn ready<A: Asks>(db: &mut A) -> Result<(), A::Error> {
    let mut failures: Vec<String> = Vec::new();
    let rows = db.ask(ENVIRONMENT, &[]).await?;
    if !get::<bool>(rows.first().ok_or(Error::Database)?, 0)? {
        failures.push("environment-drift".into());
    }
    for (name, of, body) in FUNCTIONS {
        let signature = format!("{name}({of})");
        let binds: [(&(dyn ToSql + Sync), Type); 3] = [
            (&signature, Type::TEXT),
            (&of, Type::TEXT),
            (&body, Type::TEXT),
        ];
        let rows = db.ask(FUNCTION, &binds).await?;
        let failure = match rows.first() {
            None => "function-missing",
            Some(row) if get::<Option<bool>>(row, 0)? != Some(true) => "function-drift",
            Some(row) if get::<Option<&str>>(row, 1)? != Some(MARKER) => "function-marker-drift",
            Some(_) => continue,
        };
        failures.push(format!("{failure}:{name}"));
    }
    for (name, definition) in INDEXES {
        let binds: [(&(dyn ToSql + Sync), Type); 2] =
            [(&name, Type::TEXT), (&definition, Type::TEXT)];
        let rows = db.ask(INDEX, &binds).await?;
        let [row] = rows.as_slice() else {
            failures.push(format!("index-missing:{name}"));
            continue;
        };
        let told = ["index-invalid", "index-not-ready", "index-definition-drift"];
        for (column, failure) in told.into_iter().enumerate() {
            if get::<Option<bool>>(row, column)? != Some(true) {
                failures.push(format!("{failure}:{name}"));
            }
        }
    }
    if failures.is_empty() {
        return Ok(());
    }
    let failures = failures.join(",");
    let words = format!("promotion-target-access-paths-unavailable:{failures}");
    Err(Refusal::plain(words).into())
}

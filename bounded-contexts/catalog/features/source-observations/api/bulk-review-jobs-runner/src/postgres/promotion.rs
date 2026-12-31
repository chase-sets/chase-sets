//! What a promotion asks of Catalog's database, on the transaction of one step.
use super::{
    PAGE, Settings, bound, count_cancelled, get, member,
    pictures::{self, unstored},
};
use crate::{
    UNBOUND,
    candidate::{self, Actor},
    observation,
    promotion::{
        Correction, Entry, Refusal,
        apply::{self, Step, Store, Told, alone as single},
        artwork,
        discovery::{MOST, Reads, SPENT},
        duplicate::{Items, Level, Print, PrintsOf},
        keys::{Key, Pair},
        mapping::{Ids, Table},
        pictures::{Made, Order},
        profile::{Choice, Pinned, Row, Version, small},
        reference::{Hierarchy, Pause, RECORDS, Records},
        session::Write,
    },
};
use chase_sets_catalog_admin_item_runner::{
    history::Item,
    identity::{Alias, Identity},
    postgres::{resolve, resolve_behind},
};
use chase_sets_catalog_set_keys as set_keys;
use chase_sets_projection_runner::postgres::{
    Error, Handler,
    append::{Append, Context, Decided, now},
    lane::{Claim, Ended, Halt, Held, Lane, Record, Unit, UnitEnd, UnitState},
    predicate::named,
};
use serde_json::{Value, json};
use std::{
    borrow::Cow,
    collections::BTreeSet,
    pin::pin,
    sync::{LazyLock, Mutex, PoisonError},
    time::{Duration, Instant},
};
use tokio::time::{sleep, timeout};
use tokio_postgres::{Row as Answer, types::ToSql};

mod alone;
pub use alone::keep_aliases;
#[cfg(test)]
mod tests;

/// How long a unit goes on in one pass once all it did is stored, for the next one to find.
const LIMIT: Duration = Duration::from_secs(30);
/// How soon a picture is given up once the worker is stopping.
const LOOK: Duration = Duration::from_millis(250);
/// `SET_CREATION_WAIT_MS`: how long a promotion waits while someone else creates sets.
const WAIT: Duration = Duration::from_secs(30);
/// How soon it asks again at first, and at most.
const PAUSES: [Duration; 2] = [Duration::from_millis(100), Duration::from_secs(1)];
/// What a pass has for a unit from where it begins to a last long call: the units before it may take
/// five seconds of the pass, and ten are for the steps after that call.
const ROOM: Duration = Duration::from_secs(55);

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
                AND jsonb_typeof(metadata) IS DISTINCT FROM 'null'
     FROM event_store_events
     WHERE stream_id = $1 AND stream_version >= $2
     ORDER BY stream_version
     LIMIT $3";
/// What `english-print-rarity-source.ts` reads of a stored card.
macro_rules! cards {
    ($select:literal, $which:literal) => {
        concat!(
            $select,
            " observation_id, external_key, source_record_hash, source_payload->>'id',
                normalized->>'expansionId', source_payload->>'localId',
                source_payload#>'{set,cardCount,official}',
                source_payload#>'{set,cardCount,total}',
                source_payload->>'category', source_payload->>'illustrator',
                normalized->>'rarity', source_payload->'hp', source_payload->'retreat',
                source_payload->'attacks'
             FROM catalog_source_observations WHERE ",
            $which
        )
    };
}
const TCGDEX_CARD: &str = cards!("SELECT", "observation_id = $1 AND source_record_hash = $2");
/// Every printing of a card is stored with the whole card: the one with the card's own key speaks
/// for it.
const TCGDEX_CARDS: &str = cards!(
    "SELECT DISTINCT ON (source_payload->>'id')",
    "provider_key = 'tcgdex'
       AND language_code = 'en'
       AND status <> 'rejected'
       AND normalized->>'expansionId' = ANY($1::text[])
     ORDER BY source_payload->>'id', length(external_key), external_key"
);
const PARTS: &str = "SELECT payload->'encodedPayload'
     FROM event_store_events
     WHERE stream_id = $1 AND stream_version >= $2 AND stream_version < $2 + $3
       AND event_type = 'catalog.source-observation.source-payload-chunk-recorded'
     ORDER BY stream_version";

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

/// `listProfileVersions`
const VERSIONS: &str = "SELECT provider_key, profile_key, profile_version, ingestion_unit_key,
            lifecycle, active, profile_json,
            executable_mapping_contract_json #>> '{ingestionUnitIdentity,unitKey}',
            encode(sha256(convert_to(jsonb_build_array(
                provider_key, profile_key, profile_version, ingestion_unit_key, lifecycle, active,
                profile_json, source_contract_json, fixture_contract_json, retirement_plan_json,
                executable_mapping_contract_json, migration_evidence_json, authoring_audit_json
            )::text, 'UTF8')), 'hex')
     FROM catalog_provider_integration_profile_versions
     WHERE $1 = '' OR provider_key = $1
     ORDER BY provider_key ASC, profile_version DESC, profile_key ASC";
const HOLD: &str = "LOCK TABLE catalog_provider_integration_profile_versions IN SHARE MODE";

const KEYED: &str = "SELECT reference_record_id
     FROM catalog_reference_records
     WHERE type_key = $1 AND key = $2 AND (NOT $3 OR status IN ('draft', 'active'))
     LIMIT 1";
const ATTRIBUTED: &str = "SELECT reference_record_id, attributes
     FROM catalog_reference_records
     WHERE type_key = $1 AND attributes ->> $2 = $3
       AND (NOT $4 OR status IN ('draft', 'active'))
     ORDER BY reference_record_id";

const ITEM_HOLDERS: &str = "SELECT DISTINCT reference.catalog_item_id
     FROM catalog_external_catalog_item_references AS reference
     JOIN catalog_items AS item ON item.catalog_item_id = reference.catalog_item_id
     WHERE (reference.provider_key, reference.external_key)
           IN (SELECT * FROM unnest($1::text[], $2::text[]))
       AND item.status NOT IN ('archived', 'removed')
     ORDER BY reference.catalog_item_id ASC";
const PRODUCT_HOLDERS: &str = "SELECT DISTINCT reference.catalog_item_id
     FROM catalog_external_product_references AS reference
     JOIN catalog_items AS item ON item.catalog_item_id = reference.catalog_item_id
     WHERE (reference.provider_key, reference.external_key)
           IN (SELECT * FROM unnest($1::text[], $2::text[]))
       AND item.status NOT IN ('archived', 'removed')
     ORDER BY reference.catalog_item_id ASC";
const HOLDER: &str = "SELECT reference.catalog_item_id
     FROM catalog_external_product_references AS reference
     JOIN catalog_items AS item ON item.catalog_item_id = reference.catalog_item_id
     WHERE reference.provider_key = $1 AND reference.external_key = $2
       AND item.status NOT IN ('archived', 'removed')
     LIMIT 1";
/// A list holds another one if it holds each of its entries, so one bind has them all.
const HAVING: &str = "SELECT item.catalog_item_id
     FROM catalog_items AS item
     WHERE item.status NOT IN ('archived', 'removed')
       AND item.language_code = $1
       AND item.field_values @> $2
     ORDER BY item.updated_at DESC, item.catalog_item_id ASC";
const DRAFT: &str = "SELECT item.catalog_item_id
     FROM catalog_items AS item
     LEFT JOIN catalog_external_product_references AS reference
       ON reference.catalog_item_id = item.catalog_item_id
     WHERE item.status = 'draft'
       AND item.language_code = $1
       AND item.tags @> $2
       AND item.field_values @> $3
       AND reference.catalog_item_id IS NULL
     ORDER BY item.updated_at DESC, item.catalog_item_id ASC
     LIMIT 1";
/// `onePiecePrintIdentityDisputes`
const PRINTS: &str = "SELECT print.catalog_item_id,
       ARRAY(
         SELECT reference.external_key
         FROM catalog_external_catalog_item_references AS reference
         WHERE reference.catalog_item_id = print.catalog_item_id
           AND reference.provider_key = $2
           AND starts_with(reference.external_key, $3)
         ORDER BY reference.external_key
       ),
       ARRAY(
         SELECT reference.external_key
         FROM catalog_external_product_references AS reference
         WHERE reference.catalog_item_id = print.catalog_item_id
           AND reference.provider_key = $2
           AND starts_with(reference.external_key, $4)
         ORDER BY reference.external_key
       ),
       (
         SELECT entry -> 'value'
         FROM jsonb_array_elements(print.field_values) AS entry
         JOIN catalog_fields AS field ON field.field_id = entry ->> 'fieldId'
         WHERE field.key = $5
         LIMIT 1
       )
     FROM catalog_items AS print
     WHERE print.catalog_item_id = ANY($1::text[])
     ORDER BY print.catalog_item_id ASC";

/// `resolveActiveCatalogId` of each table and key, in the order given.
const ACTIVE: &str = "SELECT coalesce(
         (SELECT blueprint_id FROM catalog_blueprints
          WHERE asked.of = 'catalog_blueprints' AND key = asked.key AND status = 'active' LIMIT 1),
         (SELECT category_id FROM catalog_categories
          WHERE asked.of = 'catalog_categories' AND key = asked.key AND status = 'active' LIMIT 1),
         (SELECT field_id FROM catalog_fields
          WHERE asked.of = 'catalog_fields' AND key = asked.key AND status = 'active' LIMIT 1))
     FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS asked (of, key, place)
     ORDER BY asked.place";

const OPERATION: &str = "SELECT gen_random_uuid()::text";
/// The lock an append takes on what a repricing request may have reserved. A step takes it before
/// it locks a stream, as the event store does.
const OWNER_LOCK: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('owner_stream:' || $1::text, 0))";
/// Locks the heads of these streams in the order given, and begins the streams that are new. A head
/// that is there is locked and left as it is. The waits for all of them share one time limit.
const HOLD_HEADS: &str =
    "INSERT INTO event_store_streams AS head (stream_id, current_version, updated_at)
     SELECT given.stream, 0, $2::text::timestamptz
     FROM unnest($1::text[]) WITH ORDINALITY AS given (stream, place) ORDER BY given.place
     ON CONFLICT (stream_id) DO UPDATE SET current_version = head.current_version WHERE false";
/// The versions of the heads held. A statement of its own, so that it sees what was committed while
/// the locks were waited for.
const READ_HEADS: &str = "SELECT head.current_version
     FROM unnest($1::text[]) WITH ORDINALITY AS given (stream, place)
     JOIN event_store_streams AS head ON head.stream_id = given.stream
     ORDER BY given.place";
const LOCKING: &str = "SAVEPOINT promotion_streams";
const UNLOCKED: &str = "ROLLBACK TO SAVEPOINT promotion_streams";
const LOCKED: &str = "RELEASE SAVEPOINT promotion_streams";
const CATEGORY_EVENTS: [&str; 2] = [
    "catalog.catalog-item.category-assigned",
    "catalog.catalog-item.category-removed",
];

/// How long a check of the functions and indexes stands that passed.
const READY: Duration = Duration::from_secs(60);
/// When this process last passed it. A check that failed is not kept.
static PASSED: Mutex<Option<Instant>> = Mutex::new(None);

fn is_ready() -> bool {
    let passed = PASSED.lock().unwrap_or_else(PoisonError::into_inner);
    passed.is_some_and(|passed| passed.elapsed() < READY)
}

/// What the event store says of a category that a repricing request still has reserved.
const RESERVED: &str = "Owner predicate write pending original terminal settlement.";

/// Why a step stops.
#[derive(Debug)]
pub enum Fault {
    Refused(Refusal),
    /// The transaction can do nothing more.
    Store(Error),
}

impl From<Refusal> for Fault {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

impl From<Error> for Fault {
    fn from(error: Error) -> Self {
        Self::Store(error)
    }
}

impl apply::Fault for Fault {
    fn moved() -> Self {
        Self::Store(Error::Database)
    }

    fn refused(self) -> Result<Refusal, Self> {
        match self {
            Self::Refused(refusal) => Ok(refusal),
            store => Err(store),
        }
    }
}

/// Catalog's database in the transaction of one step.
pub struct Catalog<'a, 'h> {
    handler: &'a mut Handler<'h>,
    context: &'a Context,
}

/// What became of the reference data of an observation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Provided {
    /// All of it is in use.
    Found,
    /// Some of it was written, and the next transaction finds that and goes on from there.
    Wrote,
    /// Someone else creates sets now.
    Busy,
    Refused(String),
}

/// `resolvePokemonReferenceHierarchy`: finds the records an observation belongs to and writes those
/// that are missing, in the transaction of `handler`.
pub async fn provide(
    handler: &mut Handler<'_>,
    context: &Context,
    profile: &Value,
    normalized: &Value,
) -> Result<Provided, Error> {
    let mut catalog = Catalog { handler, context };
    let mut hierarchy = Hierarchy::new(&mut catalog, true);
    let found = hierarchy.resolve(profile, normalized, "").await;
    match (hierarchy.pause, found) {
        (_, Err(Fault::Store(error))) => Err(error),
        (Some(Pause::Wrote), _) => Ok(Provided::Wrote),
        (Some(Pause::Busy), _) => Ok(Provided::Busy),
        (None, Err(Fault::Refused(refusal))) => Ok(Provided::Refused(refusal.words)),
        (None, Ok(_)) => Ok(Provided::Found),
    }
}

fn count(of: usize) -> Result<i64, Error> {
    i64::try_from(of).map_err(|_| Error::State)
}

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

impl Catalog<'_, '_> {
    async fn ids(
        &self,
        sql: &'static str,
        binds: &[&(dyn ToSql + Sync)],
    ) -> Result<Vec<String>, Fault> {
        let rows = self.handler.rows(sql, binds).await?;
        let ids: Result<_, Error> = rows.iter().map(|row| get(row, 0)).collect();
        Ok(ids?)
    }

    /// Adds the streams one search finds, page by page.
    async fn search(
        &self,
        sql: &'static str,
        binds: &[&(dyn ToSql + Sync)],
        found: &mut Vec<String>,
    ) -> Result<(), Fault> {
        let mut after = String::new();
        loop {
            let mut all = binds.to_vec();
            all.push(&after);
            let page = self.ids(sql, &all).await?;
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

    async fn own(&self, keys: &BTreeSet<String>) -> Result<(), Fault> {
        for key in keys {
            self.handler.rows(OWNER_LOCK, &[key]).await?;
        }
        Ok(())
    }

    /// Locks what an append of these closes and then every stream they decided on. False once
    /// one of the streams is at another version.
    async fn lock(&self, writes: &[Write]) -> Result<bool, Fault> {
        let mut keys = BTreeSet::new();
        for write in writes {
            let Some(item) = write.stream.strip_prefix("catalog.item-") else {
                continue;
            };
            for event in &write.events {
                if !CATEGORY_EVENTS.contains(&event.kind.as_ref()) {
                    continue;
                }
                let category = event.payload["categoryId"].as_str().unwrap_or_default();
                keys.insert(owner(item, category));
            }
        }
        self.own(&keys).await?;
        let streams: Vec<_> = writes.iter().map(|write| write.stream.as_str()).collect();
        self.handler.run(HOLD_HEADS, &[&streams, &now()?]).await?;
        let heads = self.handler.rows(READ_HEADS, &[&streams]).await?;
        if heads.len() != writes.len() {
            return Err(Error::Database.into());
        }
        for (head, write) in heads.iter().zip(writes) {
            if get::<i64>(head, 0)? != count(write.expected)? {
                return Ok(false);
            }
        }
        Ok(true)
    }
}

/// What a repricing request reserves to have an Item stay in a category.
fn owner(item: &str, category: &str) -> String {
    named("repricing-catalog-category", &[item, category])
}

/// The events of a write, unless it only guards its stream.
fn decided(write: &Write) -> Result<Vec<Decided>, Error> {
    let events = write.events.iter().map(|event| match event.kind {
        Cow::Borrowed(kind) => Ok(Decided {
            kind,
            payload: event.payload.clone(),
        }),
        Cow::Owned(_) => Err(Error::State),
    });
    events.collect()
}

impl Reads for Catalog<'_, '_> {
    type Error = Fault;

    async fn stream(&mut self, stream: &str) -> Result<Vec<Entry>, Fault> {
        let mut history = Vec::new();
        loop {
            let from = count(history.len())? + 1;
            let rows = self.handler.rows(STREAM, &[&stream, &from, &PAGE]).await?;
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
                history.push(Entry {
                    kind: get(row, 1)?,
                    payload,
                    corrects: candidate.map(|candidate| Correction {
                        candidate,
                        english: english.and_then(|english| english.try_into().ok()),
                    }),
                });
            }
            if count(rows.len())? < PAGE {
                return Ok(history);
            }
        }
    }

    async fn locate(&mut self, key: &Key) -> Result<Vec<String>, Fault> {
        let (Key::Item(pair) | Key::Product(pair)) = key.canonical()? else {
            return Ok(Vec::new());
        };
        let is_item = matches!(key, Key::Item(_));
        let (own, member) = match is_item {
            true => (ITEMS.as_str(), "externalCatalogItemReferences"),
            false => (PRODUCTS.as_str(), "externalProductReferences"),
        };
        let Pair { provider, external } = &pair;
        let mut found = Vec::new();
        self.search(own, &[provider, external], &mut found).await?;
        let pairs = json!({ member: [{ "providerKey": provider, "externalKey": external }] });
        self.search(SOURCES.as_str(), &[&pairs], &mut found).await?;
        if !is_item {
            self.search(LINKS.as_str(), &[provider, external], &mut found)
                .await?;
        }
        Ok(found)
    }
}

impl Records for Catalog<'_, '_> {
    async fn keyed(&mut self, of: &str, key: &str, open: bool) -> Result<Option<String>, Fault> {
        let found = self.ids(KEYED, &[&of, &key, &open]).await?;
        Ok(found.into_iter().next())
    }

    async fn attributed(
        &mut self,
        of: &str,
        attribute: &str,
        value: &str,
        open: bool,
    ) -> Result<Vec<(String, Value)>, Fault> {
        let binds: [&(dyn ToSql + Sync); 4] = [&of, &attribute, &value, &open];
        let rows = self.handler.rows(ATTRIBUTED, &binds).await?;
        let read = |row| {
            let attributes: Option<Value> = get(row, 1)?;
            Ok((get(row, 0)?, attributes.unwrap_or_else(|| json!({}))))
        };
        let read: Result<_, Error> = rows.iter().map(read).collect();
        Ok(read?)
    }

    async fn append(&mut self, write: Write) -> Result<(), Fault> {
        let events = decided(&write)?;
        let expected = count(write.expected)?;
        let append = self
            .handler
            .append(self.context, &write.stream, expected, &events);
        Ok(append.await?)
    }

    async fn lease_sets(&mut self) -> Result<bool, Fault> {
        let holder = self.operation().await?;
        set_keys::hold(self, &holder).await
    }

    async fn rows(&mut self, sql: &'static str, binds: &[&str]) -> Result<Vec<Value>, Fault> {
        set_keys::Reads::rows(self, sql, binds).await
    }

    async fn batch(&mut self, sql: &'static str) -> Result<(), Fault> {
        set_keys::Reads::batch(self, sql).await
    }
}

impl set_keys::Reads for Catalog<'_, '_> {
    type Error = Fault;

    async fn rows(&mut self, sql: &'static str, binds: &[&str]) -> Result<Vec<Value>, Fault> {
        let binds: Vec<_> = binds
            .iter()
            .map(|bind| bind as &(dyn ToSql + Sync))
            .collect();
        let rows = self.handler.rows(sql, &binds).await?;
        let rows: Result<_, Error> = rows
            .iter()
            .map(|row| Ok(get::<Option<Value>>(row, 0)?.unwrap_or_default()))
            .collect();
        Ok(rows?)
    }

    /// One after another, as a handler sends no message of several.
    async fn batch(&mut self, sql: &'static str) -> Result<(), Fault> {
        for statement in sql.split(';') {
            self.handler.run(statement, &[]).await?;
        }
        Ok(())
    }

    async fn history(&mut self, record: &str) -> Result<Vec<(String, Value)>, Fault> {
        let history = self.stream(&format!("{RECORDS}{record}")).await?;
        let history = history.into_iter();
        Ok(history.map(|entry| (entry.kind, entry.payload)).collect())
    }
}

impl Items for Catalog<'_, '_> {
    async fn holders(&mut self, level: Level, keys: &[Pair]) -> Result<Vec<String>, Fault> {
        let sql = match level {
            Level::Item => ITEM_HOLDERS,
            Level::Product => PRODUCT_HOLDERS,
        };
        let providers: Vec<&str> = keys.iter().map(|key| key.provider.as_str()).collect();
        let externals: Vec<&str> = keys.iter().map(|key| key.external.as_str()).collect();
        self.ids(sql, &[&providers, &externals]).await
    }

    async fn holder(&mut self, key: &Pair) -> Result<Option<String>, Fault> {
        let found = self.ids(HOLDER, &[&key.provider, &key.external]).await?;
        Ok(found.into_iter().next())
    }

    async fn having(&mut self, language: &str, fields: &Value) -> Result<Vec<String>, Fault> {
        self.ids(HAVING, &[&language, fields]).await
    }

    async fn draft(
        &mut self,
        language: &str,
        tags: &Value,
        fields: &Value,
    ) -> Result<Option<String>, Fault> {
        let found = self.ids(DRAFT, &[&language, tags, fields]).await?;
        Ok(found.into_iter().next())
    }

    async fn prints(&mut self, asked: PrintsOf<'_>) -> Result<Vec<Print>, Fault> {
        let PrintsOf {
            items,
            provider,
            begins: [item, link],
            art,
        } = asked;
        let binds: [&(dyn ToSql + Sync); 5] = [&items, &provider, &item, &link, &art];
        let rows = self.handler.rows(PRINTS, &binds).await?;
        let read = |row| {
            let art: Option<Value> = get(row, 3)?;
            Ok(Print {
                item: get(row, 0)?,
                items: get(row, 1)?,
                links: get(row, 2)?,
                art: art.unwrap_or_default(),
            })
        };
        let read: Result<_, Error> = rows.iter().map(read).collect();
        Ok(read?)
    }
}

impl Ids for Catalog<'_, '_> {
    type Error = Fault;

    async fn active(&mut self, keys: &[(Table, &str)]) -> Result<Vec<Option<String>>, Fault> {
        let (tables, keys): (Vec<_>, Vec<_>) =
            keys.iter().map(|(table, key)| (table.name(), *key)).unzip();
        let rows = self.handler.rows(ACTIVE, &[&tables, &keys]).await?;
        let ids: Result<_, Error> = rows.iter().map(|row| get(row, 0)).collect();
        Ok(ids?)
    }
}

impl Store for Catalog<'_, '_> {
    type Fault = Fault;

    /// `requirePromotionTargetIndexes`. What the installed functions and indexes say of themselves
    /// is compared by its hash.
    async fn ready(&mut self) -> Result<(), Fault> {
        if is_ready() {
            return Ok(());
        }
        let asked = Instant::now();
        let mut failures: Vec<String> = Vec::new();
        let rows = self.handler.rows(ENVIRONMENT, &[]).await?;
        if !get::<bool>(rows.first().ok_or(Error::Database)?, 0)? {
            failures.push("environment-drift".into());
        }
        for (name, of, body) in FUNCTIONS {
            let signature = format!("{name}({of})");
            let binds: [&(dyn ToSql + Sync); 3] = [&signature, &of, &body];
            let rows = self.handler.rows(FUNCTION, &binds).await?;
            let failure = match rows.first() {
                None => "function-missing",
                Some(row) if get::<Option<bool>>(row, 0)? != Some(true) => "function-drift",
                Some(row) if get::<Option<&str>>(row, 1)? != Some(MARKER) => {
                    "function-marker-drift"
                }
                Some(_) => continue,
            };
            failures.push(format!("{failure}:{name}"));
        }
        for (name, definition) in INDEXES {
            let rows = self.handler.rows(INDEX, &[&name, &definition]).await?;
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
            *PASSED.lock().unwrap_or_else(PoisonError::into_inner) = Some(asked);
            return Ok(());
        }
        let failures = failures.join(",");
        let words = format!("promotion-target-access-paths-unavailable:{failures}");
        Err(Refusal::plain(words).into())
    }

    async fn versions(&mut self, provider: &str) -> Result<Vec<Version>, Fault> {
        let rows = self.handler.rows(VERSIONS, &[&small(provider)]).await?;
        let mut versions = Vec::new();
        for row in &rows {
            versions.push(Version::read(Row {
                provider: get(row, 0)?,
                key: get(row, 1)?,
                version: get(row, 2)?,
                unit: get(row, 3)?,
                lifecycle: get(row, 4)?,
                is_active: get(row, 5)?,
                profile: get(row, 6)?,
                contract_unit: get(row, 7)?,
                seal: get(row, 8)?,
            })?);
        }
        Ok(versions)
    }

    async fn hold(&mut self) -> Result<(), Fault> {
        self.handler.run(HOLD, &[]).await?;
        Ok(())
    }

    async fn parts(
        &mut self,
        stream: &str,
        from: usize,
        parts: usize,
    ) -> Result<Vec<Value>, Fault> {
        let (from, parts) = (count(from)?, count(parts)?);
        let rows = self.handler.rows(PARTS, &[&stream, &from, &parts]).await?;
        let read = |row| Ok(get::<Option<Value>>(row, 0)?.unwrap_or_default());
        let read: Result<_, Error> = rows.iter().map(read).collect();
        Ok(read?)
    }

    async fn identity(&mut self, item: &Item) -> Result<Identity, Fault> {
        let resolved = resolve(&*self.handler, std::slice::from_ref(item)).await?;
        Ok(resolved.into_iter().next().ok_or(Error::State)?)
    }

    async fn behind(&mut self, item: &Item, alias: Option<&Alias>) -> Result<Identity, Fault> {
        Ok(resolve_behind(&*self.handler, item, alias).await?)
    }

    async fn reserve(&mut self, item: &str, categories: &[&str]) -> Result<(), Fault> {
        let keys = categories.iter().map(|category| owner(item, category));
        self.own(&keys.collect()).await
    }

    async fn operation(&mut self) -> Result<String, Fault> {
        let ids = self.ids(OPERATION, &[]).await?;
        Ok(ids.into_iter().next().ok_or(Error::Database)?)
    }

    fn now(&mut self) -> Result<String, Fault> {
        Ok(now()?)
    }

    /// Whoever looks again once a stream moved holds none of them. It may wait for other appends.
    async fn write(&mut self, writes: &[Write]) -> Result<bool, Fault> {
        self.handler.run(LOCKING, &[]).await?;
        let is_as_decided = self.lock(writes).await?;
        if !is_as_decided {
            self.handler.run(UNLOCKED, &[]).await?;
        }
        self.handler.run(LOCKED, &[]).await?;
        if !is_as_decided {
            return Ok(false);
        }
        let mut events = Vec::new();
        for write in writes.iter().filter(|write| !write.events.is_empty()) {
            events.push((write, count(write.expected)?, decided(write)?));
        }
        let appends = events.iter().map(|(write, loaded, events)| Append {
            stream: &write.stream,
            loaded: *loaded,
            events,
        });
        let appends: Vec<_> = appends.collect();
        self.handler.append_all(self.context, &appends).await?;
        Ok(true)
    }

    async fn correct(&mut self, write: &Write, why: &Correction) -> Result<bool, Fault> {
        let metadata = why.metadata();
        let events = decided(write)?;
        let append = self.handler.append_with(
            self.context,
            &write.stream,
            count(write.expected)?,
            &metadata,
            &events,
        );
        append.await?;
        Ok(true)
    }

    async fn tcgdex_card(&mut self, id: &str, hash: &str) -> Result<Option<artwork::Card>, Fault> {
        let rows = self.handler.rows(TCGDEX_CARD, &[&id, &hash]).await?;
        Ok(rows.first().map(card).transpose()?)
    }

    async fn tcgdex_cards(&mut self, sets: &[&str]) -> Result<Vec<artwork::Card>, Fault> {
        let rows = self.handler.rows(TCGDEX_CARDS, &[&sets]).await?;
        let cards: Result<_, Error> = rows.iter().map(card).collect();
        Ok(cards?)
    }
}

fn card(row: &Answer) -> Result<artwork::Card, Error> {
    let value = |at| get::<Option<Value>>(row, at).map(Option::unwrap_or_default);
    Ok(artwork::Card {
        observation: get(row, 0)?,
        external: get(row, 1)?,
        hash: get(row, 2)?,
        id: get(row, 3)?,
        set: get(row, 4)?,
        number: get(row, 5)?,
        official: value(6)?,
        total: value(7)?,
        category: get(row, 8)?,
        illustrator: get(row, 9)?,
        rarity: get(row, 10)?,
        hp: value(11)?,
        retreat: value(12)?,
        attacks: value(13)?,
    })
}

/// A lane whose units promote observations or bring promoted ones up to date, and what its jobs say
/// of that in words of their own.
pub trait Promotes: Lane {
    fn settings(&self) -> &Settings;
    /// The context a job was asked in, or why its units cannot be served whatever they are of.
    fn context(job: &Record) -> Result<Context, String>;
    /// Why a unit of a job fails that does not say by which version of a profile.
    fn modeless(job: &str) -> String;
    /// What the job of a unit keeps of how it ended.
    fn result(
        &self,
        held: &mut Held<'_, '_>,
        told: &Told,
    ) -> impl Future<Output = Result<Value, Halt>>;
}

/// What a unit promotes.
enum Of {
    Candidate {
        reason: String,
    },
    /// An observation by itself.
    Observation(single::Task),
    /// One that its job does not say enough of, in these words.
    Unasked(String),
}

impl Of {
    fn read<L: Promotes>(job: &Record, unit: &Unit) -> Result<Self, Error> {
        if job.kind == candidate::PROMOTION {
            let reason = job.payload.get("reason").and_then(Value::as_str);
            let reason = reason.ok_or(Error::State)?;
            let reason = format!("{reason} (bulk job {})", job.id);
            return Ok(Self::Candidate { reason });
        }
        // What a unit says goes before what its job does.
        let said = |member: &str| {
            let said = [&unit.payload, &job.payload].map(|of| of.get(member));
            said.into_iter().flatten().find(|of| !of.is_null())
        };
        if job.kind == observation::PROMOTE {
            let as_draft = said("promoteAsDraft") == Some(&Value::Bool(true));
            return Ok(Self::Observation(single::Task::Promote { as_draft }));
        }
        let choice = match said("reapplyProfileMode").and_then(Value::as_str) {
            Some(observation::ORIGINAL) => Choice::Original,
            Some(observation::NOW) => said("profileSnapshot").map_or(Choice::Now, |then| {
                let unit = then.get("ingestionUnitKey").and_then(Value::as_str);
                Choice::Then {
                    pinned: Pinned::read(then),
                    unit: unit.filter(|unit| !unit.is_empty()).map(str::to_owned),
                }
            }),
            _ => return Ok(Self::Unasked(L::modeless(&job.id))),
        };
        Ok(Self::Observation(single::Task::Reapply(choice)))
    }

    /// Whether whoever else promotes its observation does what it asks for.
    fn is_promotion(&self) -> bool {
        matches!(self, Self::Observation(task) if task.is_promotion())
    }
}

/// What is left of a unit.
#[derive(Clone)]
enum Rest {
    Candidate(Box<apply::Rest>),
    Observation(Box<single::Rest>),
}

impl Rest {
    fn waits_for(&self, made: &Made) -> bool {
        matches!(self, Self::Candidate(rest) if rest.waits_for(made))
    }
}

/// A unit as its job asks for it.
struct Asked {
    of: Of,
    id: String,
    job: String,
    unit: String,
    /// The context it was asked in, or why it cannot be served whatever its candidate is.
    context: Result<Context, String>,
}

/// What follows a transaction of a unit.
enum Turn {
    Ended(Ended),
    /// None where the unit begins once more.
    Next(Option<Box<Rest>>),
    /// It begins once more after a while.
    Busy,
    Picture(Box<Order>, Box<Rest>),
}

/// `applyCatalogMergeCandidatePromotion`, `promoteObservationIds` or `reapplyObservationIds` of the
/// unit of this claim. The last step ends the unit in its own transaction.
pub async fn promote<L: Promotes>(lane: &L, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
    let began = Instant::now();
    let (asked, is_last) = {
        let (job, unit) = (claim.job(), claim.unit().ok_or(Error::State)?);
        let id = unit.payload.get(member(&job.kind)).and_then(Value::as_str);
        let asked = Asked {
            of: Of::read::<L>(job, unit)?,
            id: id.ok_or(Error::State)?.to_owned(),
            job: job.id.clone(),
            unit: unit.id.clone(),
            context: L::context(job),
        };
        (asked, unit.attempt >= candidate::ATTEMPTS)
    };
    let mut rest = None;
    let mut made = None;
    // Why the unit ends now without another look.
    let mut spent: Option<&str> = None;
    let mut waiting: Option<(Instant, Duration)> = None;
    let mut has_waited = false;
    loop {
        let turn = claim.on(async |held: &mut Held<'_, '_>| match spent {
            Some(words) => {
                let told = asked.recovered(held).await?;
                let told = told.unwrap_or_else(|| asked.failed(words));
                asked.end(lane, held, told).await
            }
            None => asked.turn(lane, held, &rest, &made).await,
        });
        match turn.await {
            Ok(Turn::Ended(ended)) => return Ok(ended),
            Ok(Turn::Next(next)) => {
                (rest, made, waiting) = (next, None, None);
                claim.check_since(began, limit_after(rest.is_some()))?;
            }
            Ok(Turn::Picture(order, next)) => {
                claim.check_since(began, limit_after(true))?;
                if has_waited && !has_room_for(pictures::LIMIT, began.elapsed()) {
                    return Err(Halt::Pause);
                }
                let got = picture(lane, claim, &order).await?;
                if !is_last && next.waits_for(&got) {
                    return Err(Error::Database.into());
                }
                (rest, made) = (Some(next), Some(got));
            }
            Ok(Turn::Busy) => {
                let is_another = has_waited && waiting.is_none();
                if is_another && !has_room_for(WAIT, began.elapsed()) {
                    return Err(Halt::Pause);
                }
                has_waited = true;
                let (since, pause) = waiting.unwrap_or_else(|| (Instant::now(), PAUSES[0]));
                if since.elapsed() < WAIT {
                    claim.check_since(since, WAIT * 2)?;
                    sleep(pause).await;
                    waiting = Some((since, (pause * 2).min(PAUSES[1])));
                } else if is_last {
                    spent = Some(set_keys::BUSY_PROMOTION);
                } else {
                    return Err(Error::Database.into());
                }
            }
            Err(Halt::Error(Error::Unsettled)) if is_last && spent.is_none() => {
                spent = Some(RESERVED);
            }
            Err(Halt::Error(error)) => {
                let is_over = match error {
                    Error::Database => is_last,
                    Error::Handler => true,
                    _ => false,
                };
                if !is_over {
                    return Err(error.into());
                }
                let look = async |held: &mut Held<'_, '_>| match asked.recovered(held).await? {
                    Some(told) => asked.end(lane, held, told).await.map(Some),
                    None => Ok(None),
                };
                return match claim.on(look).await? {
                    Some(Turn::Ended(ended)) => Ok(ended),
                    _ => Err(Error::Handler.into()),
                };
            }
            Err(halt) => return Err(halt),
        }
    }
}

/// How long a pass may have taken for its unit to go on. What is left of a step is lost with the
/// pass, so only a stop, the end of the pass or a wait before it (`has_room_for`) keeps the next step
/// from coming. A pass that ends in the middle of a step, as in a picture after a slow first one,
/// leaves the claim to run out. That counts, so such a unit fails after ten of them.
fn limit_after(has_rest: bool) -> Duration {
    match has_rest {
        true => Duration::MAX,
        false => LIMIT,
    }
}

/// Whether `next`, which may take that long, still ends with the pass of a unit that has `spent` so
/// much. A unit that waited for someone else's sets is given back where it does not. It finds these
/// sets the next time, so it need not wait for them once more.
fn has_room_for(next: Duration, spent: Duration) -> bool {
    spent + next <= ROOM
}

/// The picture a promotion asked for, made while nothing is locked. The claim is held for its full
/// time from here, which is longer than any picture takes.
async fn picture(
    lane: &impl Promotes,
    claim: &mut Claim<'_, '_>,
    order: &Order,
) -> Result<Made, Halt> {
    let Some(studio) = &lane.settings().pictures else {
        return Ok(unstored());
    };
    claim.renew().await?;
    let began = Instant::now();
    let mut making = pin!(studio.make(order));
    loop {
        if let Ok(made) = timeout(LOOK, &mut making).await {
            return Ok(made);
        }
        claim.check_since(began, pictures::LIMIT + LOOK * 8)?;
    }
}

/// The fault of a step, which ends with its refusals.
fn stored(fault: Fault) -> Error {
    match fault {
        Fault::Store(error) => error,
        Fault::Refused(_) => Error::State,
    }
}

impl Asked {
    fn observation<'a>(
        &'a self,
        settings: &'a Settings,
        task: &'a single::Task,
    ) -> single::Unit<'a> {
        single::Unit {
            observation: &self.id,
            task,
            stores: settings.pictures.is_some(),
            rollout: match task.is_promotion() {
                true => &settings.promotions,
                false => &settings.reapplies,
            },
        }
    }

    /// How it ends before its record is looked at.
    fn failed(&self, words: &str) -> Told {
        match self.of {
            Of::Candidate { .. } => apply::failed(&self.id, words),
            Of::Observation(_) | Of::Unasked(_) => single::failed(&self.id, words),
        }
    }

    /// How it ends once it cannot be tried again, if someone else did what it was to do.
    async fn recovered(&self, held: &mut Held<'_, '_>) -> Result<Option<Told>, Halt> {
        let (true, Ok(context)) = (self.of.is_promotion(), &self.context) else {
            return Ok(None);
        };
        let mut catalog = Catalog {
            handler: &mut *held,
            context,
        };
        let told = single::recovered(&mut catalog, &self.id);
        Ok(told.await.map_err(stored)?)
    }

    /// One step. It may run again from the same `rest` once a reservation it met is settled.
    async fn turn(
        &self,
        lane: &impl Promotes,
        held: &mut Held<'_, '_>,
        rest: &Option<Box<Rest>>,
        made: &Option<Made>,
    ) -> Result<Turn, Halt> {
        let context = match &self.context {
            Ok(context) => context,
            Err(words) => return self.end(lane, held, self.failed(words)).await,
        };
        let settings = lane.settings();
        if rest.is_none() && settings.windows && !bound(held, &self.job).await? {
            return self.end(lane, held, self.failed(UNBOUND)).await;
        }
        let mut catalog = Catalog {
            handler: &mut *held,
            context,
        };
        let rest = rest.as_deref().cloned();
        let step = match &self.of {
            Of::Candidate { reason } => {
                let unit = apply::Unit {
                    candidate: &self.id,
                    job: &self.job,
                    unit: &self.unit,
                    reason,
                    actor: Actor {
                        user: &context.audit.performed_by_user_id,
                        account: &context.audit.for_account_id,
                    },
                    rollout: &settings.promotions,
                };
                let step = match rest {
                    None => Box::pin(apply::begin(&mut catalog, unit)).await,
                    Some(Rest::Candidate(rest)) => {
                        Box::pin(apply::go_on(&mut catalog, unit, *rest, made.clone())).await
                    }
                    Some(Rest::Observation(_)) => return Err(Error::State.into()),
                };
                step.map(|step| step.map(Rest::Candidate))
            }
            Of::Unasked(words) => return self.end(lane, held, self.failed(words)).await,
            Of::Observation(task) => {
                let unit = self.observation(settings, task);
                let step = match rest {
                    None => Box::pin(single::begin(&mut catalog, unit)).await,
                    Some(Rest::Observation(rest)) => {
                        Box::pin(single::go_on(&mut catalog, unit, *rest, made.clone())).await
                    }
                    Some(Rest::Candidate(_)) => return Err(Error::State.into()),
                };
                step.map(|step| step.map(Rest::Observation))
            }
        };
        let step = step.map_err(stored)?;
        match step {
            Step::End(told) => self.end(lane, held, told).await,
            Step::Again => Ok(Turn::Next(None)),
            Step::Busy => Ok(Turn::Busy),
            Step::Next(rest) => Ok(Turn::Next(Some(rest))),
            Step::Picture(order, rest) => Ok(Turn::Picture(order, rest)),
        }
    }

    async fn end(
        &self,
        lane: &impl Promotes,
        held: &mut Held<'_, '_>,
        told: Told,
    ) -> Result<Turn, Halt> {
        let state = match told.status {
            "failed" => UnitState::Failed,
            "skipped" | "skipped-not-eligible" => UnitState::Skipped,
            _ => UnitState::Completed,
        };
        let is_candidate = matches!(self.of, Of::Candidate { .. });
        let is_failed = state == UnitState::Failed;
        let result = lane.result(held, &told).await?;
        let end = UnitEnd {
            state,
            result: Some(&result),
            message: told
                .reason
                .as_deref()
                .filter(|_| is_failed || !is_candidate),
        };
        let ended = held.finish(lane, end).await?;
        if is_candidate {
            count_cancelled(held).await?;
        }
        Ok(Turn::Ended(ended))
    }
}

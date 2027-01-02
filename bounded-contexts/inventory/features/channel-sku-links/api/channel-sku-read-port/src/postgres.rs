use crate::{Listed, keys, order, proves};
use chase_sets_inventory_channel_sku_rematch_runner::{
    editions::{Printed, proves_only_edition},
    links::{REOPEN_FORMS, confirmed_printing},
    resolution::{PRINTING_CONFIRMATION, is_same_printing},
};
use chase_sets_projection_runner::{
    js,
    postgres::{Error, Handler, steps::Steps},
};
use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    time::{Duration, SystemTime},
};
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};

const INVENTORY: &str = "inventory";
/// `MAX_LISTED`.
const LISTED: usize = 100_000;
/// `OPEN_CHUNK`: how many links one transaction opens.
const CHUNK: usize = 5_000;
/// `channelSkuTriesBeforeHeld`.
pub(crate) const TRIES: i32 = 8;

// The statements keep the incumbent's text; the tests compare them with it.
pub(crate) const MARK: &str = "INSERT INTO inventory_channel_sku_listing_marks AS mark (account_id, provider_key, connection_id, export_sequence, updated_at)
         VALUES ($1, 'tcgplayer', $2, $3::bigint, $4)
         ON CONFLICT (account_id, provider_key, connection_id) DO UPDATE SET
           export_sequence = EXCLUDED.export_sequence, updated_at = EXCLUDED.updated_at
         WHERE mark.export_sequence <= EXCLUDED.export_sequence
         RETURNING export_sequence";
pub(crate) const FENCES: &str = "INSERT INTO inventory_channel_sku_fences (account_id, provider_key, sku_id)
     SELECT $1, 'tcgplayer', fence.sku_id FROM unnest($2::text[]) WITH ORDINALITY AS fence(sku_id, position)
     ORDER BY fence.position
     ON CONFLICT (account_id, provider_key, sku_id) DO NOTHING";
pub(crate) const LOCK: &str = "SELECT sku_id FROM inventory_channel_sku_fences
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
     ORDER BY length(sku_id), sku_id
     FOR UPDATE";
pub(crate) const OPEN: &str = "INSERT INTO inventory_channel_sku_links AS link
         (account_id, provider_key, sku_id, connection_id, evidence_digest, listing, state, next_attempt_at, updated_at)
       SELECT $1, 'tcgplayer', entry.sku_id, $2, entry.evidence_digest, entry.listing, 'matching',
         $4::timestamptz - CASE WHEN entry.in_stock THEN interval '100 years' ELSE interval '0' END, $4
       FROM jsonb_to_recordset($3::text::jsonb) AS entry(sku_id text, evidence_digest text, listing jsonb, in_stock boolean)
       ON CONFLICT (account_id, provider_key, sku_id) DO UPDATE SET
         connection_id = EXCLUDED.connection_id,
         evidence_digest = EXCLUDED.evidence_digest,
         listing = EXCLUDED.listing,
         state = 'matching', reason = NULL, facts = NULL, catalog_item_id = NULL, dimension_id = NULL,
         question_options = '[]'::jsonb, selected_options = '[]'::jsonb, product_id = NULL,
         seller_selection = '[]'::jsonb, form_evidence = NULL, raw_candidate = NULL,
         candidate_product_id = NULL, refused_product_ids = '{}',
         attempts = 0, claim_generation = link.claim_generation + 1,
         next_attempt_at = EXCLUDED.next_attempt_at, revision = link.revision + 1, updated_at = EXCLUDED.updated_at
       WHERE link.evidence_digest <> EXCLUDED.evidence_digest
       RETURNING sku_id";
pub(crate) const AHEAD: &str = "UPDATE inventory_channel_sku_links SET next_attempt_at = next_attempt_at - interval '100 years'
         WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
           AND state = 'matching' AND facts IS NULL AND NOT ignored AND attempts < $4
           AND next_attempt_at <= $3 AND next_attempt_at > $3::timestamptz - interval '100 years'";
pub(crate) const HELD: &str = "SELECT link.sku_id, link.facts, link.catalog_item_id,
       CASE WHEN NOT EXISTS (
         SELECT 1 FROM jsonb_path_query(card.product_schema, '$.dimensions[*]') AS dimension,
           unnest(ARRAY[dimension->>'dimensionName', dimension->>'dimensionId']) AS name
         WHERE regexp_replace(lower(name), '[^a-z0-9]', '', 'g') IN ('printing', 'finish')
       ) THEN card.card_variant END AS card_variant
     FROM inventory_channel_sku_links AS link
     LEFT JOIN inventory_catalog_items AS card
       ON card.catalog_item_id = link.catalog_item_id AND card.status = 'active'
     WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.state = 'excluded'
       AND link.reason = 'printing-not-in-catalog' AND link.facts IS NOT NULL AND link.catalog_item_id IS NOT NULL";
pub(crate) const ADDED: &str = "SELECT reference.external_key, reference.catalog_item_id
     FROM inventory_catalog_external_catalog_item_references AS reference
     JOIN inventory_catalog_items AS card ON card.catalog_item_id = reference.catalog_item_id AND card.status = 'active'
     WHERE reference.provider_key = 'tcgplayer' AND reference.external_key = ANY($1::text[])";
pub(crate) const REOPEN: &str = "UPDATE inventory_channel_sku_links SET
         state = 'matching', reason = NULL, catalog_item_id = NULL, seller_selection = '[]'::jsonb,
         attempts = 0, claim_generation = claim_generation + 1, next_attempt_at = $3,
         revision = revision + 1, updated_at = GREATEST(updated_at, $3::timestamptz)
       WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
         AND state = 'excluded' AND reason = 'printing-not-in-catalog' AND facts IS NOT NULL";
pub(crate) const ASKED: &str = "SELECT link.sku_id, link.facts->>'printing' AS printing, link.listing->>'number' AS listing_number,
       card.blueprint_id, card.language_code, card.card_number,
       ARRAY(SELECT DISTINCT other.facts->>'printing' FROM inventory_channel_sku_links AS other
         WHERE other.account_id = link.account_id AND other.provider_key = link.provider_key
           AND other.catalog_item_id = link.catalog_item_id AND other.sku_id <> link.sku_id
           AND other.state IN ('matched', 'needs-you') AND (other.state = 'matched' OR other.raw_candidate IS NOT NULL
      OR (other.seller_selection @> $3::text::jsonb AND other.dimension_id IS DISTINCT FROM $2))) AS settled
     FROM inventory_channel_sku_links AS link
     JOIN inventory_catalog_items AS card
       ON card.catalog_item_id = link.catalog_item_id AND card.status = 'active'
     WHERE link.account_id = $1 AND link.provider_key = 'tcgplayer' AND link.state = 'needs-you'
       AND link.reason = 'choose-printing' AND link.dimension_id = $2 AND NOT link.ignored
       AND link.seller_selection = '[]'::jsonb AND link.facts IS NOT NULL";
pub(crate) const SETTLED: &str = "UPDATE inventory_channel_sku_links SET
         state = 'matching', reason = NULL, catalog_item_id = NULL, dimension_id = NULL,
         question_options = '[]'::jsonb, selected_options = '[]'::jsonb,
         attempts = 0, claim_generation = claim_generation + 1, next_attempt_at = $3,
         revision = revision + 1, updated_at = GREATEST(updated_at, $3::timestamptz)
       WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
         AND state = 'needs-you' AND reason = 'choose-printing' AND dimension_id = $4 AND NOT ignored
         AND seller_selection = '[]'::jsonb AND facts IS NOT NULL";
pub(crate) const FORMS: &str = "SELECT sku_id FROM inventory_channel_sku_links
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND state = 'needs-you' AND reason = 'choose-form' AND NOT seller_marked_slab AND NOT ignored
       AND EXISTS (SELECT 1 FROM inventory_channel_sku_form_assertions AS statement
         WHERE statement.account_id = $1 AND statement.provider_key = 'tcgplayer' AND statement.assertion = 'all-raw')";
/// The seller's statement, held for the rest of the transaction.
pub(crate) const SAID: &str = "SELECT assertion FROM inventory_channel_sku_form_assertions
     WHERE account_id = $1 AND provider_key = 'tcgplayer' FOR SHARE";
pub(crate) const DECIDED: &str =
    "SELECT sku_id, ignored, catalog_item_id, selected_options, facts->>'printing' AS printing,
       facts->>'language' AS language
     FROM inventory_channel_sku_links
     WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = ANY($2::text[])
       AND (ignored OR state = 'matched')";

/// What a settled SKU is.
#[derive(Clone, Debug, PartialEq)]
pub struct Decided {
    pub sku: String,
    /// None for one the seller ignored.
    pub product: Option<Product>,
    /// What TCGplayer calls its printing and its language, where that is known.
    pub printing: Option<String>,
    pub language: Option<String>,
}

/// One product of the catalog.
#[derive(Clone, Debug, PartialEq)]
pub struct Product {
    pub item: String,
    /// Its selected options, as Inventory keeps them.
    pub options: Value,
}

/// `noteListedSkus`: opens a link for each SKU an export lists that is new, or
/// that the export says something else of, and returns how many. Those in stock are
/// due before every sold-out one. Then it opens again those held out for their
/// printing that Catalog can place now, those asked about it whose card settles it, and those
/// asked about their form although the seller said that all are raw.
///
/// `sequence` is the export's place in its connection's admissions. Once a newer
/// export was noted this one opens nothing more. Each part commits by itself, and
/// noting the same export again changes nothing. No part but the first begins after
/// `until` of the pass, and an export with more of them is to be noted again.
pub async fn note(
    steps: &mut Steps<'_>,
    account: &str,
    connection: &str,
    sequence: i64,
    listed: &[Listed],
    until: Duration,
) -> Result<u64, Error> {
    let named = !account.is_empty() && !connection.is_empty() && sequence > 0;
    let skus: HashSet<&str> = listed.iter().map(Listed::sku).collect();
    if !named || listed.len() > LISTED || skus.len() != listed.len() {
        return Err(Error::Handler);
    }
    let at = clock()?;
    let mut opened = 0;
    for (part, chunk) in listed.chunks(CHUNK).enumerate() {
        if part > 0 && steps.elapsed() >= until {
            return Err(Error::Database);
        }
        let links = steps
            .on(INVENTORY, async |handler: &mut Handler<'_>| {
                let export = (connection, sequence);
                open(handler, account, export, chunk, at).await
            })
            .await?;
        let Some(links) = links else {
            return Ok(opened);
        };
        opened += links;
    }
    steps
        .on(INVENTORY, async |handler: &mut Handler<'_>| {
            reopen_printings(handler, account, at).await
        })
        .await?;
    steps
        .on(INVENTORY, async |handler: &mut Handler<'_>| {
            reopen_settled(handler, account, at).await
        })
        .await?;
    steps
        .on(INVENTORY, async |handler: &mut Handler<'_>| {
            reopen_raw_forms(handler, account, at).await
        })
        .await?;
    Ok(opened)
}

/// `openChannelSkuLinks`. None once a newer export was noted.
async fn open(
    handler: &Handler<'_>,
    account: &str,
    (connection, sequence): (&str, i64),
    listed: &[Listed],
    at: DateTime<Utc>,
) -> Result<Option<u64>, Error> {
    let export: [&(dyn ToSql + Sync); 4] = [&account, &connection, &sequence, &at];
    // Held to the end, so a newer export's links wait for these.
    if rows(handler, MARK, &export).await?.is_empty() {
        return Ok(None);
    }
    let mut listed: Vec<&Listed> = listed.iter().collect();
    listed.sort_unstable_by_key(|listed| order(listed.sku()));
    let skus: Vec<&str> = listed.iter().map(|listed| listed.sku()).collect();
    fence(handler, account, &skus).await?;
    let entries = listed.iter().map(|listed| listed.row());
    let entries = js::stringify(&entries.collect::<Vec<_>>().into());
    let values: [&(dyn ToSql + Sync); 4] = [&account, &connection, &entries, &at];
    let links = rows(handler, OPEN, &values).await?;
    // One that waits unread from an earlier export moves ahead too.
    let in_stock = listed.iter().filter(|listed| listed.in_stock);
    let in_stock: Vec<&str> = in_stock.map(|listed| listed.sku()).collect();
    if !in_stock.is_empty() {
        execute(handler, AHEAD, &[&account, &in_stock, &at, &TRIES]).await?;
    }
    Ok(Some(links.len() as u64))
}

/// `lockChannelSkuFences`: a stock commit of these SKUs waits until the
/// transaction ends, and this waits for one that began first.
async fn fence(handler: &Handler<'_>, account: &str, skus: &[&str]) -> Result<(), Error> {
    execute(handler, FENCES, &[&account, &skus]).await?;
    rows(handler, LOCK, &[&account, &skus]).await.map(drop)
}

/// `reopenHeldOutChannelSkuPrintings`.
async fn reopen_printings(
    handler: &Handler<'_>,
    account: &str,
    at: DateTime<Utc>,
) -> Result<u64, Error> {
    let held = rows(handler, HELD, &[&account]).await?;
    if held.is_empty() {
        return Ok(0);
    }
    let mut cards = Vec::new();
    for row in &held {
        let (sku, facts, item): (&str, Value, &str) = (get(row, 0)?, get(row, 1)?, get(row, 2)?);
        let fact = |name: &str| facts[name].as_str().ok_or(Error::State);
        let printing = fact("printing")?;
        let proven = proves(get(row, 3)?, printing);
        cards.push((sku, keys(fact("productId")?, printing), item, proven));
    }
    let keys: HashSet<&str> = cards
        .iter()
        .flat_map(|(_, keys, ..)| keys.iter().map(String::as_str))
        .collect();
    let keys: Vec<&str> = keys.into_iter().collect();
    let added = rows(handler, ADDED, &[&keys]).await?;
    let added = added.iter().map(|row| Ok((get(row, 0)?, get(row, 1)?)));
    let added = added.collect::<Result<HashMap<&str, &str>, Error>>()?;
    // One held out against its own Item stays as it is, unless the label proves it.
    let mut skus: Vec<&str> = cards
        .iter()
        .filter(|(_, keys, item, proven)| {
            let named = keys.iter().find_map(|key| added.get(key.as_str()));
            *proven || named.is_some_and(|named| named != item)
        })
        .map(|(sku, ..)| *sku)
        .collect();
    if skus.is_empty() {
        return Ok(0);
    }
    skus.sort_unstable_by_key(|sku| order(sku));
    fence(handler, account, &skus).await?;
    execute(handler, REOPEN, &[&account, &skus, &at]).await
}

/// `reopenSettledChannelSkuPrintingQuestions`. One that is ignored, or that the seller answered
/// anything about, stays as it is, and so does one whose card holds another printing of the seller's.
async fn reopen_settled(
    handler: &Handler<'_>,
    account: &str,
    at: DateTime<Utc>,
) -> Result<u64, Error> {
    let confirmed = confirmed_printing();
    let asked = rows(
        handler,
        ASKED,
        &[&account, &PRINTING_CONFIRMATION, &confirmed],
    )
    .await?;
    let mut skus: Vec<&str> = Vec::new();
    for row in &asked {
        let card = Printed {
            blueprint: get(row, 3)?,
            language: get(row, 4)?,
            number: get(row, 5)?,
        };
        let (printing, listing): (Option<&str>, Option<&str>) = (get(row, 1)?, get(row, 2)?);
        let settled: Vec<Option<&str>> = get(row, 6)?;
        let is_settled = |printing: &str| {
            let mut others = settled.iter().flatten();
            proves_only_edition(card, listing, printing)
                && others.all(|other| is_same_printing(other, printing))
        };
        if printing.is_some_and(is_settled) {
            skus.push(get(row, 0)?);
        }
    }
    if skus.is_empty() {
        return Ok(0);
    }
    skus.sort_unstable_by_key(|sku| order(sku));
    fence(handler, account, &skus).await?;
    let values: [&(dyn ToSql + Sync); 4] = [&account, &skus, &at, &PRINTING_CONFIRMATION];
    execute(handler, SETTLED, &values).await
}

/// `reopenRawChannelSkuForms`: the questions that the statement "all are raw" has answered, asked before
/// it was made or by a release that asked about a card the seller also stocks graded.
async fn reopen_raw_forms(
    handler: &Handler<'_>,
    account: &str,
    at: DateTime<Utc>,
) -> Result<u64, Error> {
    let asked = rows(handler, FORMS, &[&account]).await?;
    let skus = asked.iter().map(|row| get(row, 0));
    let mut skus = skus.collect::<Result<Vec<&str>, Error>>()?;
    if skus.is_empty() {
        return Ok(0);
    }
    // It can have changed since, and these may be questions asked under the new one.
    let said = rows(handler, SAID, &[&account]).await?;
    let said: Option<&str> = said.first().map(|row| get(row, 0)).transpose()?.flatten();
    if said != Some("all-raw") {
        return Ok(0);
    }
    skus.sort_unstable_by_key(|sku| order(sku));
    fence(handler, account, &skus).await?;
    let at = at.to_rfc3339_opts(SecondsFormat::Millis, true);
    execute(handler, REOPEN_FORMS, &[&account, &skus, &at]).await
}

/// `readDecidedChannelSkuProducts`. A SKU that is still open, or that Catalog
/// cannot place yet, is left out.
pub async fn decided(
    handler: &Handler<'_>,
    account: &str,
    skus: &[&str],
) -> Result<Vec<Decided>, Error> {
    if skus.is_empty() {
        return Ok(Vec::new());
    }
    let found = rows(handler, DECIDED, &[&account, &skus]).await?;
    let read = |row: &Row| {
        let product = || {
            Ok::<_, Error>(Product {
                item: get(row, 2)?,
                options: get(row, 3)?,
            })
        };
        let ignored: bool = get(row, 1)?;
        Ok(Decided {
            sku: get(row, 0)?,
            product: (!ignored).then(product).transpose()?,
            printing: get(row, 4)?,
            language: get(row, 5)?,
        })
    };
    found.iter().map(read).collect()
}

/// `new Date()`.
fn clock() -> Result<DateTime<Utc>, Error> {
    let now = DateTime::<Utc>::from(SystemTime::now());
    DateTime::from_timestamp_millis(now.timestamp_millis()).ok_or(Error::State)
}

async fn execute(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[&(dyn ToSql + Sync)],
) -> Result<u64, Error> {
    let statement = handler.prepare(sql).await?;
    handler.execute(&statement, values).await
}

async fn rows(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, Error> {
    let statement = handler.prepare(sql).await?;
    handler.query(&statement, values).await
}

fn get<'a, T: FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
}

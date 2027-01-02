//! Every set that has something to look at: `set-directory.ts`.

use crate::{counts::Counts, search::Statements, told};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_discovery_search_paging::lexical::listing_visibility;
use chase_sets_discovery_set_browse::{Picture, SET_TYPES, release_date, set_code};
use chase_sets_event_store::Pool;
use http::{HeaderValue, header::CACHE_CONTROL};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// How far up a set's game and series are looked for: `MAX_REFERENCE_EXPANSION_DEPTH`.
const STEPS: usize = 4;

/// The items of a set mostly have the same references, so those are read once for all items that share them. A set's
/// game and series are looked for as far up as its own page looks.
fn statement() -> String {
    let visible = listing_visibility();
    format!(
        r#"WITH RECURSIVE listed AS (
       SELECT DISTINCT listing.catalog_catalog_item_id AS catalog_item_id
       FROM discovery_market_listings AS listing
       INNER JOIN discovery_market_accounts AS account ON account.account_id = listing.account_id
       WHERE {visible}
     ), same AS (
       SELECT item.reference_filter_values AS found_in, count(*) AS items, count(listed.catalog_item_id) AS listed
       FROM discovery_search_items AS item
       LEFT JOIN listed ON listed.catalog_item_id = item.catalog_item_id
       WHERE item.status = 'active'
       GROUP BY item.reference_filter_values
     ), counted AS (
       SELECT part.type_key, part.id, sum(same.items)::int AS items, sum(same.listed)::int AS listed
       FROM same
       CROSS JOIN LATERAL (
         SELECT DISTINCT part ->> 'typeKey' AS type_key, lower(part ->> 'referenceId') AS id
         FROM jsonb_path_query(same.found_in, 'strict $[*]', '{{}}', true) AS part
       ) AS part
       WHERE part.type_key = ANY($1::text[])
       GROUP BY part.type_key, part.id
     ), sets AS (
       SELECT record.reference_record_id, record.type_key, record.slug, record.name, record.attributes,
         record.relationships, counted.items, counted.listed
       FROM counted
       INNER JOIN discovery_search_catalog_reference_records AS record
         ON lower(record.reference_record_id) = counted.id AND record.type_key = counted.type_key
       WHERE record.status = 'active' AND record.slug <> ''
     ), above AS (
       SELECT reference_record_id AS set_id, reference_record_id AS id, type_key, 0 AS steps FROM sets
       UNION
       SELECT above.set_id, next.reference_record_id, next.type_key, above.steps + 1
       FROM above
       INNER JOIN discovery_search_catalog_reference_records AS record ON record.reference_record_id = above.id
       CROSS JOIN LATERAL jsonb_path_query(record.relationships, 'strict $[*]', '{{}}', true) AS relationship
       INNER JOIN discovery_search_catalog_reference_records AS next
         ON next.reference_record_id = relationship ->> 'referenceId'
       WHERE above.steps < {STEPS} AND above.type_key <> 'product-line'
     ), nearest AS (
       SELECT DISTINCT ON (above.set_id, above.type_key) above.set_id, above.type_key, record.reference_record_id,
         record.key, record.name
       FROM above
       INNER JOIN discovery_search_catalog_reference_records AS record ON record.reference_record_id = above.id
       WHERE above.type_key IN ('product-line', 'series') AND record.status = 'active'
       ORDER BY above.set_id, above.type_key, above.steps, record.reference_record_id
     )
     SELECT sets.reference_record_id, sets.type_key, sets.slug, sets.name, sets.attributes,
       game.reference_record_id AS game_id, game.key AS game_key, game.name AS game_name, series.name AS series,
       sets.items, sets.listed,
       release.reference_record_id AS release_id,
       artwork.logo, artwork.symbol, game_artwork.logo AS game_logo
     FROM sets
     LEFT JOIN discovery_search_catalog_reference_records AS release
       ON release.reference_record_id = jsonb_path_query_first(
         sets.relationships, 'strict $[*] ? (@.relationshipType == "section-of")', '{{}}', true
       ) ->> 'referenceId'
       AND release.reference_record_id <> sets.reference_record_id AND release.status = 'active'
       AND release.slug <> '' AND release.type_key = ANY($1::text[])
     LEFT JOIN nearest AS game ON game.set_id = sets.reference_record_id AND game.type_key = 'product-line'
     LEFT JOIN nearest AS series ON series.set_id = sets.reference_record_id AND series.type_key = 'series'
     LEFT JOIN discovery_reference_artwork AS artwork ON artwork.reference_record_id = sets.reference_record_id
     LEFT JOIN discovery_reference_artwork AS game_artwork ON game_artwork.reference_record_id = game.reference_record_id
     ORDER BY sets.attributes ->> 'release-date' DESC NULLS LAST, sets.name, sets.reference_record_id"#
    )
}

#[derive(Deserialize)]
struct Row {
    reference_record_id: String,
    type_key: String,
    slug: String,
    name: String,
    attributes: Value,
    game_id: Option<String>,
    game_key: Option<String>,
    game_name: Option<String>,
    series: Option<String>,
    items: u64,
    listed: u64,
    release_id: Option<String>,
    logo: Option<Picture>,
    symbol: Option<Picture>,
    game_logo: Option<Picture>,
}

#[derive(Debug, PartialEq, Serialize)]
struct Game {
    id: String,
    key: String,
    name: String,
    logo: Option<Picture>,
}

/// `DiscoverySetSummary`
#[derive(Debug, PartialEq, Serialize)]
struct Set {
    reference_record_id: String,
    type_key: String,
    slug: String,
    name: String,
    code: Option<String>,
    game: Option<Game>,
    series: Option<String>,
    release_date: Option<String>,
    item_count: u64,
    for_sale_count: u64,
    release_id: Option<String>,
    logo: Option<Picture>,
    symbol: Option<Picture>,
}

impl From<Row> for Set {
    fn from(row: Row) -> Self {
        let (game, logo) = (
            row.game_id.zip(row.game_key).zip(row.game_name),
            row.game_logo,
        );
        Self {
            code: set_code(&row.attributes).map(str::to_owned),
            release_date: release_date(&row.attributes).map(str::to_owned),
            reference_record_id: row.reference_record_id,
            type_key: row.type_key,
            slug: row.slug,
            name: row.name,
            game: game.map(|((id, key), name)| Game {
                id,
                key,
                name,
                logo,
            }),
            series: row.series,
            item_count: row.items,
            for_sale_count: row.listed,
            release_id: row.release_id,
            logo: row.logo,
            symbol: row.symbol,
        }
    }
}

/// Counting reads every item, so everybody shares one count. After a minute the next reader starts a new one and is
/// still told the old one, which is never more than ten minutes old. It waits its turn with the counts of searches,
/// which leave a connection to everything else.
pub async fn sets(db: &Pool, counts: &Counts<Value>, turns: Statements) -> Result<Answer, Failed> {
    let db = db.clone();
    let sets = counts.read("sets", || async move { turns.next(counted(&db)).await });
    let mut answer = told(200, sets.await?)?;
    let kept = HeaderValue::from_static("public, max-age=60, stale-while-revalidate=300");
    answer.headers.push((CACHE_CONTROL, kept));
    Ok(answer)
}

async fn counted(db: &Pool) -> Result<Value, Failed> {
    let found = rows::all(db, &statement(), &[Bind::Texts(&SET_TYPES)]).await?;
    let found = found.into_iter().map(Value::Object);
    let sets = found.map(|row| rows::read::<Row>(row).map(Set::from));
    let sets = sets.collect::<Result<Vec<_>, _>>()?;
    Ok(json!({ "sets": sets }))
}

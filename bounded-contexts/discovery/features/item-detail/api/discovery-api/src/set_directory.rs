//! Every set that has something to look at: `set-directory.ts`.

use crate::{counts::Counts, told};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_discovery_search_paging::lexical::listing_visibility;
use chase_sets_discovery_set_browse::{SET_TYPES, release_date, set_code};
use chase_sets_event_store::Pool;
use http::{HeaderValue, header::CACHE_CONTROL};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// The items of a set mostly have the same references, so those are read once for all items that share them.
fn statement() -> String {
    let visible = listing_visibility();
    format!(
        r#"WITH listed AS (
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
       SELECT part ->> 'typeKey' AS type_key, lower(part ->> 'referenceId') AS id,
         sum(items)::int AS items, sum(listed)::int AS listed,
         min(jsonb_path_query_first(found_in, 'strict $[*] ? (@.typeKey == "product-line")', '{{}}', true) ->> 'referenceId') AS game_id,
         min(jsonb_path_query_first(found_in, 'strict $[*] ? (@.typeKey == "series")', '{{}}', true) ->> 'referenceId') AS series_id
       FROM same
       CROSS JOIN LATERAL jsonb_path_query(found_in, 'strict $[*]', '{{}}', true) AS part
       WHERE part ->> 'typeKey' = ANY($1::text[])
       GROUP BY 1, 2
     )
     SELECT record.reference_record_id, record.type_key, record.slug, record.name, record.attributes,
       game.reference_record_id AS game_id, game.slug AS game_slug, game.name AS game_name, series.name AS series,
       counted.items, counted.listed,
       jsonb_path_query_first(
         record.relationships, 'strict $[*] ? (@.relationshipType == "section-of")', '{{}}', true
       ) ->> 'referenceId' AS release_id
     FROM counted
     INNER JOIN discovery_search_catalog_reference_records AS record
       ON lower(record.reference_record_id) = counted.id AND record.type_key = counted.type_key
     LEFT JOIN discovery_search_catalog_reference_records AS game ON game.reference_record_id = counted.game_id
     LEFT JOIN discovery_search_catalog_reference_records AS series ON series.reference_record_id = counted.series_id
     WHERE record.status = 'active' AND record.slug <> ''
     ORDER BY record.attributes ->> 'release-date' DESC NULLS LAST, record.name, record.reference_record_id"#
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
    game_slug: Option<String>,
    game_name: Option<String>,
    series: Option<String>,
    items: u64,
    listed: u64,
    release_id: Option<String>,
}

#[derive(Debug, PartialEq, Serialize)]
struct Game {
    id: String,
    slug: String,
    name: String,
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
}

impl From<Row> for Set {
    fn from(row: Row) -> Self {
        let game = row.game_id.zip(row.game_slug).zip(row.game_name);
        Self {
            code: set_code(&row.attributes).map(str::to_owned),
            release_date: release_date(&row.attributes).map(str::to_owned),
            reference_record_id: row.reference_record_id,
            type_key: row.type_key,
            slug: row.slug,
            name: row.name,
            game: game.map(|((id, slug), name)| Game { id, slug, name }),
            series: row.series,
            item_count: row.items,
            for_sale_count: row.listed,
            release_id: row.release_id,
        }
    }
}

/// Counting reads every item, so everybody shares what was counted less than a minute ago.
pub async fn sets(db: &Pool, counts: &Counts<Value>) -> Result<Answer, Failed> {
    let db = db.clone();
    let sets = counts.read("sets", || async move { counted(&db).await });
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

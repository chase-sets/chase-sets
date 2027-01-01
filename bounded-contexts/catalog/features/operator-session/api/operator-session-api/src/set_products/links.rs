//! Gives the Items of a set the product id of their exact printing: `linkTcgplayerCardProducts`. Their own
//! card source has no such id, and TCGplayer's card adds nothing else, so it becomes a reference on the
//! Item that exists.

use super::cards::{Card, Linked, Printing, matched};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{
    Entry,
    item::{self, Item},
};
use chase_sets_catalog_scope_sync_batch_runner::postgres::products::Open;
use chase_sets_projection_runner::postgres::{Error, Handler, job::Write};
use serde_json::{Value, json};
use std::{borrow::Cow, collections::HashMap};
use tokio_postgres::{Row, types::FromSql};

/// In the order they were sent in.
const CARDS: &str = "SELECT (card.of->>'productId')::int, card.of->>'productName',
         card.of->>'number', card.of->>'rarityName'
     FROM catalog_sealed_request_parts part,
         jsonb_array_elements(part.post->'products') WITH ORDINALITY card(of, place)
     WHERE part.request_id = $1::text::uuid
     ORDER BY part.part_index, card.place";
const PRINTINGS: &str = "SELECT DISTINCT item.catalog_item_id,
              candidate.proposed_catalog_item_facts_json->>'name',
              candidate.identity_json->>'collectorNumber',
              candidate.identity_json->>'variantKey'
         FROM catalog_merge_candidates candidate
         JOIN catalog_items item ON item.catalog_item_id = candidate.applied_catalog_item_id
        WHERE candidate.scope_record_id = $1 AND candidate.status = 'promoted'
          AND candidate.identity_json->>'productForm' = $2
          AND candidate.identity_json->>'languageCode' = 'en'
          AND candidate.identity_json->>'collectorNumber' IS NOT NULL
          AND candidate.proposed_catalog_item_facts_json->>'name' IS NOT NULL
          AND item.status <> 'archived'";
const REFERENCES: &str = "SELECT external_key, catalog_item_id FROM catalog_external_catalog_item_references
        WHERE provider_key = 'tcgplayer' AND (catalog_item_id = ANY($1::text[]) OR external_key = ANY($2::text[]))";
const HISTORIES: &str = "SELECT stream_id, event_type, payload, stream_version
     FROM event_store_events
     WHERE stream_id = ANY($1)
     ORDER BY stream_id, stream_version";

const PROVIDER: &str = "tcgplayer";
const ACCOUNT: &str = "acc_identity_system";
/// How many Items are read, and written, at once.
const PART: usize = 100;

/// What came of the cards.
#[derive(Debug, Default)]
pub struct Done {
    pub linked: usize,
    /// Those whose Item has the reference already.
    pub same: usize,
    /// Those no Item took, each with why and what it is called.
    pub left_out: Vec<Value>,
}

/// Why the cards got no links.
pub enum Failed {
    /// The links themselves were not written.
    Unwritten(Error),
    Otherwise(Error),
}

impl From<Error> for Failed {
    fn from(why: Error) -> Self {
        Self::Otherwise(why)
    }
}

pub async fn link(handler: &mut Handler<'_>, open: &Open, user: &str) -> Result<Done, Failed> {
    let game = open.of("ingestionUnitKey");
    let game = game.and_then(|unit| unit.split(':').nth(1));
    let game = game.ok_or(Error::State)?.to_owned();
    let cards = handler.rows(CARDS, &[&open.request()]).await?;
    let cards = cards.iter().map(card).collect::<Result<Vec<_>, _>>()?;
    let form = format!("{game}-card-print");
    let printings = handler.rows(PRINTINGS, &[&open.record, &form]).await?;
    let printings = printings.iter().map(printing);
    let printings = printings.collect::<Result<Vec<_>, _>>()?;
    let linked = linked(handler, &cards, &printings).await?;

    let found = matched(&game, &cards, &printings, &linked);
    let mut done = Done::default();
    let mut left_out = found.left_out;
    for part in found.matches.chunks(PART) {
        let streams = part
            .iter()
            .map(|(_, at)| format!("{}{}", item::STREAM, printings[*at].item));
        let streams: Vec<String> = streams.collect();
        let mut histories = histories(handler, &streams).await?;
        let mut writes = Vec::new();
        for (stream, (at, _)) in streams.into_iter().zip(part) {
            let history = histories.remove(&stream).unwrap_or_default();
            let command = json!({
                "type": "LinkExternalCatalogItemReference",
                "providerKey": PROVIDER,
                "externalKey": name(cards[*at].id),
            });
            let held = Item::read(&history).map_err(|_| Error::State)?;
            match held.decide(&command) {
                Ok(Some(written)) => {
                    let Cow::Borrowed(kind) = written.kind else {
                        return Err(Error::State.into());
                    };
                    done.linked += 1;
                    writes.push(Write {
                        stream,
                        length: history.len(),
                        events: vec![(kind, written.payload)],
                    });
                }
                Ok(None) => done.same += 1,
                // An Item archived since the read model was written takes no link. The set's other cards do.
                Err(_) => left_out.push((*at, "catalog-item-refused")),
            }
        }
        let written = handler.append_as(user, ACCOUNT, writes).await;
        written.map_err(Failed::Unwritten)?;
    }
    let told = |(at, code): (usize, &str)| {
        let card: &Card = &cards[at];
        json!({ "productId": card.id, "code": code, "label": label(card) })
    };
    done.left_out = left_out.into_iter().map(told).collect();
    Ok(done)
}

/// The references of these Items, and of these cards wherever they are.
async fn linked(
    handler: &Handler<'_>,
    cards: &[Card],
    printings: &[Printing],
) -> Result<Linked, Error> {
    let items: Vec<&str> = printings.iter().map(|one| one.item.as_str()).collect();
    let keys: Vec<String> = cards.iter().map(|card| name(card.id)).collect();
    let mut linked = Linked::default();
    for row in &handler.rows(REFERENCES, &[&items, &keys]).await? {
        let (key, item): (String, String) = (get(row, 0)?, get(row, 1)?);
        // One that is called otherwise is no card of this list, but its Item has it.
        let id = key.strip_prefix("product:");
        let id = id.filter(|id| !id.starts_with(['0', '+']));
        let id: i32 = id.and_then(|id| id.parse().ok()).unwrap_or(0);
        linked.cards.entry(item.clone()).or_default().insert(id);
        linked.items.insert(id, item);
    }
    Ok(linked)
}

async fn histories(
    handler: &Handler<'_>,
    streams: &[String],
) -> Result<HashMap<String, Vec<Entry>>, Error> {
    let mut histories: HashMap<String, Vec<Entry>> = HashMap::new();
    for row in &handler.rows(HISTORIES, &[&streams]).await? {
        let history = histories.entry(get(row, 0)?).or_default();
        history.push(Entry {
            kind: get(row, 1)?,
            payload: get(row, 2)?,
            corrects: None,
            at: None,
        });
        // None is missing.
        if i64::try_from(history.len()) != Ok(get(row, 3)?) {
            return Err(Error::State);
        }
    }
    Ok(histories)
}

fn card(row: &Row) -> Result<Card, Error> {
    Ok(Card {
        id: get(row, 0)?,
        name: get(row, 1)?,
        number: get(row, 2)?,
        rarity: get(row, 3)?,
    })
}

fn printing(row: &Row) -> Result<Printing, Error> {
    Ok(Printing {
        item: get(row, 0)?,
        name: get(row, 1)?,
        number: get(row, 2)?,
        variant: get(row, 3)?,
    })
}

fn get<'a, T: FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
}

fn name(id: i32) -> String {
    format!("product:{id}")
}

/// By which an operator finds the card.
fn label(card: &Card) -> String {
    let parts = [
        card.number.as_deref(),
        Some(card.name.as_str()),
        card.rarity.as_deref(),
    ];
    parts.into_iter().flatten().collect::<Vec<_>>().join(" / ")
}

//! Gives the Items of a set the product id of their exact printing: `linkTcgplayerCardProducts`. Their own
//! card source has no such id, and TCGplayer's card adds nothing else, so it becomes a reference on the
//! Item that exists.

use super::{
    cards::{self, Card, Linked, Match, Printing, Reference},
    pokemon::{self, Finish},
};
use chase_sets_catalog_bulk_review_jobs_runner::{
    postgres::targets::HOLDERS,
    promotion::{
        Entry,
        item::{self, Item},
    },
};
use chase_sets_catalog_scope_sync_batch_runner::postgres::products::Open;
use chase_sets_projection_runner::postgres::{Error, Handler, job::Write};
use serde_json::{Value, json};
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
};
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
/// Every finish, promoted or not: one that is promoted after this was read must still keep its place.
const FINISHES: &str = "SELECT DISTINCT candidate.identity_json->>'collectorNumber',
                    candidate.identity_json->>'variantKey'
               FROM catalog_merge_candidates candidate
              WHERE candidate.scope_record_id = $1 AND candidate.status <> 'rejected'
                AND candidate.identity_json->>'productForm' = 'single'
                AND candidate.identity_json->>'languageCode' = 'en'
                AND candidate.identity_json->>'collectorNumber' IS NOT NULL";
const HISTORIES: &str = "SELECT stream_id, event_type, payload, stream_version
     FROM event_store_events
     WHERE stream_id = ANY($1)
     ORDER BY stream_id, stream_version";

const LINKED: &str = "catalog.catalog-item.external-catalog-item-reference-linked";
/// The printings that can share a product with a plain one.
const SHARED: [&str; 3] = ["foil", "1st-edition", "reverse-holofoil"];

const POKEMON: &str = "pokemon";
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
    let form = match game.as_str() {
        POKEMON => "single".to_owned(),
        _ => format!("{game}-card-print"),
    };
    let printings = handler.rows(PRINTINGS, &[&open.record, &form]).await?;
    let printings = printings.iter().map(printing);
    let printings = printings.collect::<Result<Vec<_>, _>>()?;
    let keys = cards.iter().flat_map(|card| {
        let shared = SHARED.map(|printing| format!("{}:{printing}", name(card.id)));
        [name(card.id)].into_iter().chain(shared)
    });
    let keys: Vec<String> = keys.collect();
    let references = references(handler, &printings, &keys).await?;
    let holders = holders(handler, &keys).await?;

    let (matches, mut left_out) = match game.as_str() {
        POKEMON => {
            let finishes = handler.rows(FINISHES, &[&open.record]).await?;
            let finishes = finishes.iter().map(finish);
            let finishes = finishes.collect::<Result<Vec<_>, _>>()?;
            let all = with_holders(&references, &keys, &holders);
            let found = pokemon::matched(&cards, &printings, &finishes, &all);
            (found.matches, found.left_out)
        }
        _ => {
            let found = cards::matched(&game, &cards, &printings, &linked(&references));
            let matches = found.matches.into_iter().map(|(card, printing)| Match {
                card,
                item: printings[printing].item.clone(),
                key: name(cards[card].id),
            });
            (matches.collect(), found.left_out)
        }
    };

    let mut of_item: HashMap<&str, Vec<&Reference>> = HashMap::new();
    for reference in &references {
        let own = of_item.entry(&reference.item).or_default();
        own.push(reference);
    }
    let has_another = |one: &Match| {
        let mut own = of_item.get(one.item.as_str()).into_iter().flatten();
        own.any(|held| held.product() != cards::product(&one.key))
    };
    let mut done = Done::default();
    // By the place of their match, in whose order they are told.
    let mut refused: Vec<(usize, usize, &str)> = Vec::new();
    let mut open = Vec::new();
    for (place, one) in matches.iter().enumerate() {
        let stream = format!("{}{}", item::STREAM, one.item);
        match holders.get(&one.key) {
            // The read model shows a key on the Item it was last given to, and its stream who has it.
            Some(held) if held.iter().any(|held| *held != stream) => {
                let code = "marketplace-product-on-another-item";
                refused.push((place, one.card, code));
            }
            Some(_) if !has_another(one) => done.same += 1,
            _ => open.push((place, stream, one)),
        }
    }
    let mut open = open.as_slice();
    while !open.is_empty() {
        let mut streams = HashSet::new();
        // An Item that gets two keys gets them one after the other.
        let part = open.iter().take(PART);
        let part = part.take_while(|(_, stream, _)| streams.insert(stream.as_str()));
        let (part, rest) = open.split_at(part.count());
        open = rest;
        let streams: Vec<String> = part.iter().map(|(_, stream, _)| stream.clone()).collect();
        let mut histories = histories(handler, &streams).await?;
        let mut writes = Vec::new();
        for (stream, (place, _, one)) in streams.into_iter().zip(part) {
            let history = histories.remove(&stream).unwrap_or_default();
            let command = json!({
                "type": "LinkExternalCatalogItemReference",
                "providerKey": PROVIDER,
                "externalKey": one.key,
            });
            let held = Item::read(&history).map_err(|_| Error::State)?;
            let is_given = has_product(&held, cards::product(&one.key));
            match held.decide(&command) {
                // An Item archived since the read model was written takes no link, nor does one that was
                // given another product since. The set's other cards do.
                _ if is_given => refused.push((*place, one.card, REFUSED)),
                Err(_) => refused.push((*place, one.card, REFUSED)),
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
            }
        }
        let written = handler.append_as(user, ACCOUNT, writes).await;
        written.map_err(Failed::Unwritten)?;
    }
    refused.sort_by_key(|(place, _, _)| *place);
    left_out.extend(refused.into_iter().map(|(_, card, code)| (card, code)));
    let told = |(at, code): (usize, &str)| {
        let card: &Card = &cards[at];
        json!({ "productId": card.id, "code": code, "label": label(card) })
    };
    done.left_out = left_out.into_iter().map(told).collect();
    Ok(done)
}

const REFUSED: &str = "catalog-item-refused";

/// `hasAnotherProduct`
fn has_product(item: &Item, product: &str) -> bool {
    let held = item.told["externalCatalogItemReferences"].as_array();
    held.into_iter().flatten().any(|held| {
        let key = held["externalKey"].as_str().unwrap_or_default();
        held["providerKey"] == PROVIDER && cards::product(key) != product
    })
}

/// The references of these Items, and these keys wherever they are.
async fn references(
    handler: &Handler<'_>,
    printings: &[Printing],
    keys: &[String],
) -> Result<Vec<Reference>, Error> {
    let items: Vec<&str> = printings.iter().map(|one| one.item.as_str()).collect();
    let rows = handler.rows(REFERENCES, &[&items, &keys]).await?;
    let reference = |row: &Row| -> Result<Reference, Error> {
        Ok(Reference {
            key: get(row, 0)?,
            item: get(row, 1)?,
        })
    };
    rows.iter().map(reference).collect()
}

/// `linkedStreams`: the streams that have each of these keys now.
async fn holders(
    handler: &Handler<'_>,
    keys: &[String],
) -> Result<HashMap<String, Vec<String>>, Error> {
    let mut holders: HashMap<String, Vec<String>> = HashMap::new();
    for row in &handler.rows(&HOLDERS, &[&PROVIDER, &keys]).await? {
        let (key, stream, kind): (String, String, String) =
            (get(row, 0)?, get(row, 1)?, get(row, 2)?);
        if kind == LINKED {
            holders.entry(key).or_default().push(stream);
        }
    }
    Ok(holders)
}

/// What the read model shows and what it has not reached yet, each link once.
fn with_holders(
    references: &[Reference],
    keys: &[String],
    holders: &HashMap<String, Vec<String>>,
) -> Vec<Reference> {
    let stored = keys.iter().filter_map(|key| holders.get_key_value(key));
    let stored = stored.flat_map(|(key, streams)| {
        let items = streams
            .iter()
            .filter_map(|one| one.strip_prefix(item::STREAM));
        items.map(|item| Reference {
            key: key.clone(),
            item: item.to_owned(),
        })
    });
    let mut met = HashSet::new();
    let all = references.iter().cloned().chain(stored);
    all.filter(|one| met.insert(one.clone())).collect()
}

fn linked(references: &[Reference]) -> Linked {
    let mut linked = Linked::default();
    for Reference { key, item } in references {
        // One that is called otherwise is no card of this list, but its Item has it.
        let id = key.strip_prefix("product:");
        let id = id.filter(|id| !id.starts_with(['0', '+']));
        let id: i32 = id.and_then(|id| id.parse().ok()).unwrap_or(0);
        linked.cards.entry(item.clone()).or_default().insert(id);
        linked.items.insert(id, item.clone());
    }
    linked
}

fn finish(row: &Row) -> Result<Finish, Error> {
    Ok(Finish {
        number: get(row, 0)?,
        variant: get(row, 1)?,
    })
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
            by: None,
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

//! Which marketplace products a reviewed candidate's Item is linked to: `referencesInItemFinish`.
use super::{
    Row,
    stored::{Candidate, members, observation},
};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{
    Entry,
    item::{FIELD_SET, Item},
    keys::Pair,
    list, text,
};
use chase_sets_projection_runner::js;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

const ITEMS: &str = "externalCatalogItemReferences";
const UNLINKED: &str = "catalog.catalog-item.external-catalog-item-reference-unlinked";

#[derive(Debug, Clone, PartialEq)]
pub enum References {
    /// Whatever its Item is like.
    These(Vec<Value>),
    /// Those that go with the finish its Item states.
    InFinish(InFinish),
}

/// A TCGdex card's marketplace products belong to the finish its record states. The Item can have
/// another one: until it is promoted again, or for good when a person chose it. Then the products
/// are not its own.
#[derive(Debug, Clone, PartialEq)]
pub struct InFinish {
    candidate: String,
    /// The field its plan names. An older plan names none, but no other field holds a finish.
    field: Option<String>,
    /// Whether the candidate keeps a finish that TCGdex does not state any more.
    is_held: bool,
    proposed: Vec<Value>,
    /// Those of them that the reviewer never saw.
    added: Vec<Value>,
    cards: Vec<Card>,
}

/// What TCGdex says of the card now.
#[derive(Debug, Clone, PartialEq)]
struct Card {
    finish: Option<String>,
    products: HashSet<Pair>,
}

impl Card {
    fn of(facts: &Value) -> Self {
        let products = list(facts, ITEMS).iter().filter_map(key);
        Self {
            finish: text(facts, "cardVariantLabel").map(|label| js::trim(label).to_owned()),
            products: products.collect(),
        }
    }
}

fn key(of: &Value) -> Option<Pair> {
    Some(Pair::of(of)?.canonical())
}

impl References {
    pub fn of(
        held: &Candidate,
        incoming: &Value,
        rows: &HashMap<String, Row>,
        is_held: bool,
        added: Vec<Value>,
    ) -> Self {
        let cards = members(incoming).iter().filter_map(|member| {
            let is_told = text(member, "providerKey") == Some("tcgdex");
            let row = rows.get(observation(member).filter(|_| is_told)?)?;
            let is_card = text(&row.normalized, "kind") == Some("pokemon-card");
            is_card.then(|| Card::of(&row.normalized))
        });
        let cards: Vec<Card> = cards.collect();
        let proposed = list(incoming, "proposedExternalCatalogItemReferences");
        match (cards.is_empty(), proposed.is_empty()) {
            (true, _) => Self::These(added),
            (false, true) => Self::These(Vec::new()),
            (false, false) => Self::InFinish(InFinish {
                candidate: held.id.clone().unwrap_or_default(),
                field: held.finish.clone(),
                is_held,
                proposed: proposed.to_vec(),
                added,
                cards,
            }),
        }
    }

    /// How many wait until the candidate has an Item.
    pub fn waiting(&self) -> usize {
        match self {
            Self::These(references) => references.len(),
            Self::InFinish(of) if of.is_held => 0,
            Self::InFinish(of) => of.added.len(),
        }
    }

    pub fn is_none(&self) -> bool {
        matches!(self, Self::These(references) if references.is_empty())
    }

    /// Those to link now. The Item is as its history and what was linked since make it.
    pub fn for_item(&self, item: &Item, history: &[Entry]) -> Vec<&Value> {
        match self {
            Self::These(references) => references.iter().collect(),
            Self::InFinish(of) => of.for_item(item, history),
        }
    }
}

impl InFinish {
    fn for_item(&self, item: &Item, history: &[Entry]) -> Vec<&Value> {
        let stated = list(&item.told, "fieldValues").iter();
        let stated = stated.filter(|held| {
            let field = self.field.as_deref();
            field.is_none_or(|field| text(held, "fieldId") == Some(field))
        });
        let stated: HashSet<&str> = stated.filter_map(|held| text(held, "value")).collect();
        let is_stated = |card: &&Card| {
            let finish = card.finish.as_deref();
            finish.is_some_and(|finish| stated.contains(finish))
        };
        let agreeing: Vec<&Card> = self.cards.iter().filter(is_stated).collect();

        let mut references: Vec<&Value> = match self.is_held || self.is_corrected(history) {
            // Correcting an Item's finish unlinked the products of the old one, so now every
            // product of its card counts, not only those the reviewer never saw.
            true => {
                let settled = self.settled(item, history);
                let is_open = |of: &&Value| !key(of).is_some_and(|key| settled.contains(&key));
                self.proposed.iter().filter(is_open).collect()
            }
            false => self.added.iter().collect(),
        };
        if self.is_held {
            // Another provider's record of the card is still of the reviewed finish, so only the
            // card's own count.
            references.retain(|of| {
                key(of).is_some_and(|key| agreeing.iter().any(|card| card.products.contains(&key)))
            });
        } else if agreeing.len() != self.cards.len() {
            references.clear();
        }
        references
    }

    fn is_ours(&self, entry: &Entry) -> bool {
        let corrects = entry.corrects.as_ref();
        corrects.is_some_and(|corrects| corrects.candidate == self.candidate)
    }

    /// Whether a later promotion of the candidate wrote the finish.
    fn is_corrected(&self, history: &[Entry]) -> bool {
        let Some(field) = &self.field else {
            return false;
        };
        history.iter().any(|entry| {
            entry.kind == FIELD_SET
                && text(&entry.payload, "fieldId") == Some(field)
                && self.is_ours(entry)
        })
    }

    /// What the Item is linked to, and what somebody else unlinked last.
    fn settled(&self, item: &Item, history: &[Entry]) -> HashSet<Pair> {
        let linked: HashSet<Pair> = list(&item.told, ITEMS).iter().filter_map(key).collect();
        let mut settled = linked.clone();
        for entry in history.iter().filter(|entry| entry.kind == UNLINKED) {
            let Some(key) = key(&entry.payload).filter(|key| !linked.contains(key)) else {
                continue;
            };
            match self.is_ours(entry) {
                true => settled.remove(&key),
                false => settled.insert(key),
            };
        }
        settled
    }
}

#[cfg(test)]
mod tests;

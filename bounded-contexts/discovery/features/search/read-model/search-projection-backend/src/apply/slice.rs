//! A fan-out's items, read and written together. The rows, their order and the
//! source guard are `refresh`'s: only the number of statements differs.
use super::{
    Applied, Error, Pass, Transaction,
    refresh::{Container, document_binds},
    sql,
};
use crate::{
    document::{DimensionOption, ItemRow, Mirrors},
    envelope::array,
    references::reference_id,
};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// Items read at once, and the most rows one statement writes.
const ITEMS: usize = 100;
/// Bytes of document text after which a statement takes no further row.
const BYTES: usize = 1024 * 1024;

/// The shared records the slice has read so far, each once. A document looks
/// them up by ID, so those that only other items use change nothing in it.
#[derive(Default)]
struct Shared {
    mirrors: Mirrors,
    asked: HashSet<(Kind, String)>,
    /// Where each reference record is in `mirrors`.
    references: HashMap<String, usize>,
    /// Every Blueprint's options but those now in `mirrors`, which holds one
    /// Blueprint's at a time: a document takes all it finds, in their order.
    options: HashMap<String, Vec<DimensionOption>>,
    blueprint: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Kind {
    Blueprint,
    Category,
    Field,
    Reference,
}

impl Shared {
    /// The IDs nobody has asked for yet, each once.
    fn new_ids<'a>(&mut self, kind: Kind, ids: impl Iterator<Item = &'a str>) -> Vec<String> {
        ids.filter(|id| self.asked.insert((kind, (*id).to_owned())))
            .map(str::to_owned)
            .collect()
    }

    fn use_blueprint(&mut self, id: Option<&str>) {
        if self.blueprint.as_deref() == id {
            return;
        }
        let next = id
            .and_then(|id| self.options.remove(id))
            .unwrap_or_default();
        let last = std::mem::replace(&mut self.mirrors.dimensions, next);
        if let Some(last_id) = std::mem::replace(&mut self.blueprint, id.map(str::to_owned)) {
            self.options.insert(last_id, last);
        }
    }
}

/// Documents not yet written: a column for each bind, and each item's terms.
#[derive(Default)]
struct Batch {
    ids: Vec<String>,
    columns: Vec<Vec<Value>>,
    terms: Vec<Vec<String>>,
    bytes: usize,
}

fn blueprint(item: &ItemRow) -> Option<&str> {
    item.blueprint_id.as_deref().filter(|id| !id.is_empty())
}

fn repeats_a_category(item: &ItemRow) -> bool {
    let mut seen = HashSet::new();
    !item.category_ids.iter().all(|id| seen.insert(id))
}

impl<T: Transaction> Pass<'_, T> {
    pub(super) fn refresh_slice(&mut self, ids: &[String]) -> Applied<T> {
        let mut shared = Shared::default();
        for ids in ids.chunks(ITEMS) {
            let items: Vec<ItemRow> = self.rows(sql::SLICE_ITEMS, json!(ids))?;
            let containers: Vec<Container> = self.rows(sql::SLICE_CONTAINERS, json!(ids))?;
            let containers: HashSet<_> = containers
                .into_iter()
                .map(|row| row.container_catalog_item_id)
                .collect();
            self.read_shared(&mut shared, &items)?;
            let items: HashMap<_, _> = items
                .iter()
                .map(|item| (item.catalog_item_id.as_str(), item))
                .collect();
            let mut batch = Batch::default();
            for id in ids {
                let item = items.get(id.as_str()).copied();
                let Some(item) = item.filter(|i| i.status != "archived" && !repeats_a_category(i))
                else {
                    // Removed from the index, or its Categories repaired first.
                    self.write(&mut batch)?;
                    self.refresh(id, false)?;
                    continue;
                };
                let contents = if containers.contains(id) {
                    self.rows(sql::CONTENTS, json!(id))?
                } else {
                    vec![]
                };
                shared.use_blueprint(blueprint(item));
                let document = shared
                    .mirrors
                    .document(Some(item), &contents, self.aliases)
                    .map_err(Error::Document)?
                    .ok_or(Error::InvalidRow)?;
                let binds = document_binds(&document);
                batch.push(id, binds, document.identity_terms);
                if batch.bytes >= BYTES {
                    self.write(&mut batch)?;
                }
            }
            self.write(&mut batch)?;
        }
        Ok(())
    }

    fn read_shared(&mut self, shared: &mut Shared, items: &[ItemRow]) -> Applied<T> {
        let items = || items.iter().filter(|item| item.status != "archived");
        let fields = items().flat_map(|i| i.field_values.iter().map(|f| f.field_id.as_str()));
        let fields = shared.new_ids(Kind::Field, fields);
        if !fields.is_empty() {
            let rows = self.rows(sql::FIELDS, json!(fields))?;
            shared.mirrors.fields.extend(rows);
        }
        let categories = items().flat_map(|i| i.category_ids.iter().map(String::as_str));
        let categories = shared.new_ids(Kind::Category, categories);
        if !categories.is_empty() {
            let rows = self.rows(sql::CATEGORIES, json!(categories))?;
            shared.mirrors.categories.extend(rows);
        }
        let blueprints = shared.new_ids(Kind::Blueprint, items().filter_map(blueprint));
        if !blueprints.is_empty() {
            let rows = self.rows(sql::BLUEPRINT_NAMES, json!(blueprints))?;
            shared.mirrors.blueprints.extend(rows);
        }
        for id in blueprints {
            let options = self.rows(sql::OPTIONS, json!(id))?;
            shared.options.insert(id, options);
        }
        self.read_references(shared, items())
    }

    /// The records within four edges of any of the items' own, as
    /// `references` finds them for one item. A record read before still leads
    /// to its neighbours: it may have been at the edge then.
    fn read_references<'a>(
        &mut self,
        shared: &mut Shared,
        items: impl Iterator<Item = &'a ItemRow>,
    ) -> Applied<T> {
        let mut frontier: Vec<String> = items
            .flat_map(|item| &item.field_values)
            .filter_map(|field| reference_id(&field.value).map(str::to_owned))
            .collect();
        let mut reached = HashSet::new();
        for _ in 0..=4 {
            frontier.retain(|id| reached.insert(id.clone()));
            let unread = shared.new_ids(Kind::Reference, frontier.iter().map(String::as_str));
            if !unread.is_empty() {
                for row in
                    self.rows::<crate::document::ReferenceRow>(sql::REFERENCES, json!(unread))?
                {
                    let records = &mut shared.mirrors.references;
                    shared
                        .references
                        .insert(row.reference_record_id.clone(), records.len());
                    records.push(row);
                }
            }
            frontier = frontier
                .iter()
                .filter_map(|id| shared.references.get(id))
                .flat_map(|&at| array(&shared.mirrors.references[at].relationships))
                .filter_map(|edge| edge["referenceId"].as_str())
                .map(str::to_owned)
                .collect();
            if frontier.is_empty() {
                break;
            }
        }
        Ok(())
    }

    /// Every lock before the first row, as `upsert` takes an item's before its
    /// row: a market refresh still in flight commits first or finds the row.
    fn write(&mut self, batch: &mut Batch) -> Applied<T> {
        let Batch {
            ids,
            columns,
            terms,
            ..
        } = std::mem::take(batch);
        if ids.is_empty() {
            return Ok(());
        }
        self.query(sql::SLICE_LOCKS, &[json!(ids)])?;
        let columns: Vec<_> = columns.into_iter().map(Value::Array).collect();
        let written: Vec<super::cascade::Item> = self
            .query(sql::SLICE_UPSERT, &columns)?
            .rows
            .into_iter()
            .map(|row| serde_json::from_value(row).map_err(|_| Error::InvalidRow))
            .collect::<Result<_, _>>()?;
        if written.is_empty() {
            return Ok(());
        }
        let written: HashSet<_> = written.into_iter().map(|r| r.catalog_item_id).collect();
        let (mut kept, mut owners, mut words) = (vec![], vec![], vec![]);
        for (id, terms) in ids.into_iter().zip(terms) {
            if !written.contains(&id) {
                continue;
            }
            owners.extend(std::iter::repeat_n(id.clone(), terms.len()));
            words.extend(terms);
            kept.push(id);
        }
        let kept = json!(kept);
        self.query(
            sql::SLICE_TERMS,
            &[kept.clone(), json!(owners), json!(words)],
        )?;
        self.query(sql::SLICE_MARKET, &[kept])?;
        Ok(())
    }
}

impl Batch {
    fn push(&mut self, id: &str, binds: Vec<Value>, terms: Vec<String>) {
        self.columns.resize_with(binds.len(), Vec::new);
        self.ids.push(id.to_owned());
        self.terms.push(terms);
        for (column, value) in self.columns.iter_mut().zip(binds) {
            self.bytes += value.as_str().map_or(0, str::len);
            column.push(value);
        }
    }
}

#[cfg(test)]
#[path = "slice_tests.rs"]
mod tests;

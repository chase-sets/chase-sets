//! An event that changes only which Dimension options items show. Their rows then take
//! the new list alone, which every item of a Blueprint shares.
use super::{Applied, BUDGET, Cursor, Error, Outcome, Pass, Transaction, cascade::Shown, sql};
use crate::{Refresh, Write, document::DimensionOption, localized::stringify};
use serde_json::json;
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

/// Rows one of the budget's items stands for, and those one statement writes.
const ROWS: usize = 10;
const CHUNK: usize = 50;
/// A pass writes no further chunk after this long. Its rows stay locked until it ends, and whoever
/// writes a price or a vector waits for one no longer than 5 seconds.
const TIME: Duration = Duration::from_secs(4);

named_row! {
    pub struct Listed {
        pub catalog_item_id: String,
        pub blueprint_id: String,
    }
}

impl Write {
    /// Whether items show nothing of the event but their list of Dimension options.
    pub(super) fn is_of_lists(&self) -> bool {
        matches!(
            self,
            Self::ReplaceDimensions(_)
                | Self::UpsertDimension { .. }
                | Self::UpsertOption { .. }
                | Self::ReorderOptions(_)
        )
    }
}

impl<T: Transaction> Pass<'_, T> {
    /// `cascade` for such an event: the same cursor site and order of items, so that
    /// whoever refreshes them in full goes on from its cursor, and the other way round.
    pub(super) fn relist(&mut self, scope: Refresh, id: &str, shown: Shown) -> Applied<T, Outcome> {
        let Some(cursor) = self.site(shown)? else {
            return Ok(Outcome::Complete);
        };
        let by = match scope {
            Refresh::Blueprint => sql::LISTED_BY_BLUEPRINT,
            _ => sql::LISTED_BY_DIMENSION,
        };
        let after = cursor.cursor_id.as_deref();
        let mut items: Vec<Listed> = self.rows(by, json!(id))?;
        items.retain(|item| after.is_none_or(|last| utf16(&item.catalog_item_id).gt(utf16(last))));
        items.sort_unstable_by(|a, b| utf16(&a.catalog_item_id).cmp(utf16(&b.catalog_item_id)));

        let room = self.tx.allowance().map_err(Error::Port)?.min(BUDGET) * ROWS;
        let began = Instant::now();
        let mut lists = HashMap::new();
        let mut written = 0;
        for chunk in items[..room.min(items.len())].chunks(CHUNK) {
            if written > 0 && began.elapsed() >= TIME {
                break;
            }
            self.write_lists(chunk, &mut lists)?;
            written += chunk.len();
        }
        let completed = written == items.len();
        let refreshed = written.div_ceil(ROWS);
        let last = items[..written].last();
        let cursor = Cursor {
            cursor_id: last
                .map(|item| item.catalog_item_id.clone())
                .or(cursor.cursor_id),
            completed,
            started: true,
        };
        self.tx
            .save_cursor(cursor, refreshed)
            .map_err(Error::Port)?;
        Ok(if completed {
            Outcome::Complete
        } else {
            Outcome::Partial { refreshed }
        })
    }

    /// `lists` keeps each Blueprint's for the next chunk.
    fn write_lists(&mut self, items: &[Listed], lists: &mut HashMap<String, String>) -> Applied<T> {
        for item in items {
            if lists.contains_key(&item.blueprint_id) {
                continue;
            }
            let options: Vec<DimensionOption> =
                self.rows(sql::OPTIONS, json!(item.blueprint_id))?;
            let list = options
                .iter()
                .map(DimensionOption::filter)
                .collect::<Result<Vec<_>, _>>()
                .map_err(Error::Document)?;
            lists.insert(item.blueprint_id.clone(), stringify(&json!(list)));
        }
        let (ids, of): (Vec<_>, Vec<_>) = items
            .iter()
            .map(|item| (&item.catalog_item_id, &item.blueprint_id))
            .unzip();
        let (blueprints, texts): (Vec<_>, Vec<_>) =
            lists.iter().filter(|(id, _)| of.contains(id)).unzip();
        self.send(
            sql::LISTS,
            &[json!(ids), json!(of), json!(blueprints), json!(texts)],
        )
    }
}

fn utf16(text: &str) -> std::str::EncodeUtf16<'_> {
    text.encode_utf16()
}

#[cfg(test)]
#[path = "lists_tests.rs"]
mod tests;

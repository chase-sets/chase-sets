use super::{Applied, BUDGET, Cursor, Error, Outcome, Pass, Transaction, sql};
use crate::Refresh;
use indexmap::IndexSet;
use serde_json::json;

named_row! {
    pub struct Item {
        pub catalog_item_id: String,
    }
}
named_row! {
    pub struct Related {
        pub reference_record_id: String,
    }
}

impl<T: Transaction> Pass<'_, T> {
    fn referencing(&mut self, id: &str) -> Applied<T, Vec<Item>> {
        let mut visited = IndexSet::new();
        let mut frontier = vec![id.to_owned()];
        for _ in 0..4 {
            if frontier.is_empty() {
                break;
            }
            let rows: Vec<Related> = self.rows(sql::RELATED, json!(frontier))?;
            frontier = rows
                .into_iter()
                .map(|row| row.reference_record_id)
                .filter(|id| visited.insert(id.clone()))
                .collect();
        }
        let mut items = Vec::new();
        for reference in std::iter::once(id).chain(visited.iter().map(String::as_str)) {
            items.extend(self.rows::<Item>(sql::REFERENCING, json!(reference))?);
        }
        Ok(items)
    }

    pub(super) fn cascade(&mut self, scope: Refresh, id: &str) -> Applied<T, Outcome> {
        let rows = match scope {
            Refresh::Blueprint => self.rows(sql::BY_BLUEPRINT, json!(id))?,
            Refresh::Field => {
                self.rows(sql::BY_FIELD, json!(json!([{"fieldId":id}]).to_string()))?
            }
            Refresh::Dimension => self.rows(sql::BY_DIMENSION, json!(id))?,
            Refresh::Category => self.rows(sql::BY_CATEGORY, json!(json!([id]).to_string()))?,
            Refresh::ReferenceGraph => self.referencing(id)?,
            _ => unreachable!("only fan-out refreshes visit the cursor"),
        };
        let cursor = self.tx.load_cursor().map_err(Error::Port)?;
        if cursor.completed {
            return Ok(Outcome::Complete);
        }
        let (slice, completed) = page(rows, cursor.cursor_id.as_deref());
        if slice.len() > self.tx.allowance().map_err(Error::Port)? {
            // Leave the site where it was. The event stays pending, and a
            // transaction with room for the whole chunk refreshes it.
            self.tx
                .save_cursor(
                    Cursor {
                        cursor_id: cursor.cursor_id,
                        completed: false,
                    },
                    0,
                )
                .map_err(Error::Port)?;
            return Ok(Outcome::Partial { refreshed: 0 });
        }
        for id in &slice {
            self.refresh(id, false)?;
        }
        let refreshed = slice.len();
        let cursor_id = slice.into_iter().last().or(cursor.cursor_id);
        self.tx
            .save_cursor(
                Cursor {
                    cursor_id,
                    completed,
                },
                refreshed,
            )
            .map_err(Error::Port)?;
        Ok(if completed {
            Outcome::Complete
        } else {
            Outcome::Partial { refreshed }
        })
    }
}

// JS '<' is UTF-16 code-unit ordering, not Unicode scalar or DB collation.
fn page(rows: Vec<Item>, after: Option<&str>) -> (Vec<String>, bool) {
    let mut ids: Vec<_> = rows
        .into_iter()
        .map(|r| r.catalog_item_id)
        .filter(|id| after.is_none_or(|last| id.encode_utf16().cmp(last.encode_utf16()).is_gt()))
        .collect();
    ids.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    ids.dedup();
    let done = ids.len() <= BUDGET;
    ids.truncate(BUDGET);
    (ids, done)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn resumes_after_the_last_unique_utf16_id() {
        let rows = || {
            (0..499)
                .rev()
                .map(|n| format!("a{n:03}"))
                .chain(["\u{e000}", "\u{10000}", "a101", "\u{10000}"].map(String::from))
                .map(|catalog_item_id| Item { catalog_item_id })
                .collect()
        };
        let (first, done) = page(rows(), None);
        assert!(!done);
        assert_eq!(first.len(), 500);
        assert_eq!(first[499], "\u{10000}");
        assert_eq!(
            page(rows(), Some(&first[499])),
            (vec!["\u{e000}".to_string()], true)
        );
    }
}

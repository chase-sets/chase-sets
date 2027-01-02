use super::{Applied, BUDGET, Cursor, Error, Outcome, Pass, Transaction, mirrors::js_number, sql};
use crate::{Plan, Refresh, Write};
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

named_row! {
    pub struct StoredCategory {
        pub slug: String,
        pub name: String,
        pub status: String,
    }
}

/// What an event changes of what items show, as far as their refresh goes.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Shown {
    Changed,
    /// The record stands as the event leaves it. That is also so once the event's
    /// own first transaction has written it, so only its first may say it.
    Same,
    /// No item shows the record at all, before or after the event's write, or a later
    /// event refreshes all that do.
    Nowhere,
}

impl<T: Transaction> Pass<'_, T> {
    /// What the event changes of its record as items show it. Read before the
    /// event's own write. Without a stored record, or for any other kind of event,
    /// the answer is that it changes.
    ///
    /// A Category shows its name, the slug that follows from it, and its status.
    /// A Blueprint shows its name, apart from its rules, which another event sets.
    /// An option is shown only by items of a Blueprint that allows it, never with
    /// its code or its applicability. A Blueprint that allows it later refreshes
    /// its own items.
    pub(super) fn shown(&mut self, plan: &Plan) -> Applied<T, Shown> {
        if !self.tx.in_slices() {
            return Ok(Shown::Changed);
        }
        let same = match &plan.write {
            Write::UpsertCategory {
                name,
                slug,
                revision: true,
                ..
            } => self
                .category(&plan.id)?
                .is_some_and(|stored| stored.name == *name && stored.slug == *slug),
            Write::CategoryStatus { status, .. } => self
                .category(&plan.id)?
                .is_some_and(|stored| stored.status == status.as_str()),
            Write::UpsertOption {
                option_id,
                label,
                display_order,
                numeric_value,
                status,
                ..
            } => {
                let allowing = self.query(sql::ALLOWING, &[json!(option_id)])?;
                if allowing.rows.is_empty() {
                    return Ok(Shown::Nowhere);
                }
                let shown = [
                    json!(option_id),
                    json!(plan.id),
                    json!(label),
                    json!(display_order),
                    json!(numeric_value.map(js_number).transpose()?),
                    json!(status),
                ];
                !self.query(sql::OPTION_SHOWN, &shown)?.rows.is_empty()
            }
            Write::ReviseBlueprint(name) => !self
                .query(sql::BLUEPRINT_SHOWN, &[json!(plan.id), json!(name)])?
                .rows
                .is_empty(),
            _ => false,
        };
        Ok(if same { Shown::Same } else { Shown::Changed })
    }

    fn category(&mut self, id: &str) -> Applied<T, Option<StoredCategory>> {
        Ok(self.rows(sql::CATEGORY_SHOWN, json!(id))?.pop())
    }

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

    /// The event's cursor, unless its items are all refreshed or need no refresh.
    pub(super) fn site(&mut self, shown: Shown) -> Applied<T, Option<Cursor>> {
        let cursor = self.tx.load_cursor().map_err(Error::Port)?;
        // The record also stands as it is once this event's own first transaction
        // has written it. Its cursor, saved with that write, tells the two apart.
        let is_done = match shown {
            Shown::Changed => false,
            Shown::Same => !cursor.started,
            Shown::Nowhere => true,
        };
        if is_done && !cursor.completed {
            let done = Cursor {
                completed: true,
                ..cursor
            };
            self.tx.save_cursor(done, 0).map_err(Error::Port)?;
            return Ok(None);
        }
        Ok(Some(cursor).filter(|cursor| !cursor.completed))
    }

    pub(super) fn cascade(
        &mut self,
        scope: Refresh,
        id: &str,
        shown: Shown,
    ) -> Applied<T, Outcome> {
        let Some(cursor) = self.site(shown)? else {
            return Ok(Outcome::Complete);
        };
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
        let (slice, completed) = page(rows, cursor.cursor_id.as_deref());
        if slice.len() > self.tx.allowance().map_err(Error::Port)? {
            // Leave the site where it was. The event stays pending, and a
            // transaction with room for the whole chunk refreshes it.
            self.tx
                .save_cursor(
                    Cursor {
                        cursor_id: cursor.cursor_id,
                        completed: false,
                        started: true,
                    },
                    0,
                )
                .map_err(Error::Port)?;
            return Ok(Outcome::Partial { refreshed: 0 });
        }
        if self.tx.in_slices() {
            self.refresh_slice(&slice)?;
        } else {
            for id in &slice {
                self.refresh(id, false)?;
            }
        }
        let refreshed = slice.len();
        let cursor_id = slice.into_iter().last().or(cursor.cursor_id);
        self.tx
            .save_cursor(
                Cursor {
                    cursor_id,
                    completed,
                    started: true,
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
#[path = "cascade_tests.rs"]
mod unchanged_tests;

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

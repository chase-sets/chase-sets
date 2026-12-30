//! When a Category event leaves its items alone.
use super::*;
use crate::{
    Status,
    apply::{Reply, apply},
};
use serde_json::Value;

struct Store {
    slices: bool,
    stored: Option<[&'static str; 3]>,
    cursor: Cursor,
    allowance: usize,
    seen: Vec<&'static str>,
    saved: Vec<(Cursor, usize)>,
}

impl Transaction for Store {
    type Error = ();
    fn query(&mut self, sql: &'static str, _: &[Value]) -> Result<Reply, ()> {
        self.seen.push(sql);
        let rows: Vec<_> = match sql {
            sql::CATEGORY_SHOWN => self
                .stored
                .iter()
                .map(|[name, slug, status]| json!({"name":name,"slug":slug,"status":status}))
                .collect(),
            sql::BY_CATEGORY => vec![json!({"catalog_item_id":"gone"})],
            _ => vec![],
        };
        Ok(Reply {
            count: rows.len(),
            rows,
        })
    }
    fn load_cursor(&mut self) -> Result<Cursor, ()> {
        Ok(std::mem::take(&mut self.cursor))
    }
    fn save_cursor(&mut self, cursor: Cursor, refreshed: usize) -> Result<(), ()> {
        self.saved.push((cursor, refreshed));
        Ok(())
    }
    fn allowance(&mut self) -> Result<usize, ()> {
        Ok(self.allowance)
    }
    fn in_slices(&self) -> bool {
        self.slices
    }
    fn now(&mut self) -> Result<String, ()> {
        panic!()
    }
}

fn store() -> Store {
    Store {
        slices: true,
        stored: Some(["Series", "series", "active"]),
        cursor: Cursor::default(),
        allowance: BUDGET,
        seen: vec![],
        saved: vec![],
    }
}

fn revision() -> Write {
    Write::UpsertCategory {
        name: "Series".into(),
        slug: "series".into(),
        position: 7,
        revision: true,
    }
}

/// Whether the event looked for its items, after writing its own record.
fn fans_out(store: &mut Store, write: Write) -> bool {
    let write_sql = match write {
        Write::UpsertCategory { .. } => sql::CATEGORY,
        _ => sql::CATEGORY_STATUS,
    };
    let plan = Plan {
        id: "series".into(),
        recorded_at: "at".into(),
        write,
    };
    let outcome = apply(store, &plan, false).unwrap();
    let at = |text| store.seen.iter().position(|sql| *sql == text);
    assert!(at(sql::CATEGORY_SHOWN) < at(write_sql));
    assert!(at(write_sql).is_some());
    let (cursor, refreshed) = store.saved.pop().unwrap();
    assert!(store.saved.is_empty());
    assert_eq!(cursor.completed, outcome == Outcome::Complete);
    assert!(at(sql::BY_CATEGORY).is_some() || refreshed == 0);
    at(sql::BY_CATEGORY).is_some()
}

#[test]
fn an_event_that_changes_nothing_items_show_refreshes_none() {
    assert!(!fans_out(&mut store(), revision()));
    let status = |status| Write::CategoryStatus {
        status,
        position: 7,
    };
    assert!(!fans_out(&mut store(), status(Status::Active)));
    assert!(fans_out(&mut store(), status(Status::Deprecated)));
    // On a page without room for a refresh the event completes too.
    let mut full = Store {
        allowance: 0,
        ..store()
    };
    assert!(!fans_out(&mut full, revision()));
}

#[test]
fn anything_else_refreshes_them() {
    for stored in [
        None,
        Some(["Other", "series", "active"]),
        Some(["Series", "other", "active"]),
    ] {
        assert!(fans_out(&mut Store { stored, ..store() }, revision()));
    }
    let mut one_by_one = Store {
        slices: false,
        ..store()
    };
    let plan = Plan {
        id: "series".into(),
        recorded_at: "at".into(),
        write: revision(),
    };
    apply(&mut one_by_one, &plan, false).unwrap();
    assert!(!one_by_one.seen.contains(&sql::CATEGORY_SHOWN));
    assert!(one_by_one.seen.contains(&sql::BY_CATEGORY));
}

#[test]
fn a_fan_out_under_way_goes_on_though_its_own_name_is_stored_by_now() {
    // Left whole by the transaction that wrote the name, which had no room.
    let mut first = Store {
        stored: Some(["Before", "before", "active"]),
        allowance: 0,
        ..store()
    };
    assert!(fans_out(&mut first, revision()));
    for cursor_id in [None, Some("earlier".to_owned())] {
        let cursor = Cursor {
            cursor_id,
            completed: false,
            started: true,
        };
        assert!(fans_out(&mut Store { cursor, ..store() }, revision()));
    }
}

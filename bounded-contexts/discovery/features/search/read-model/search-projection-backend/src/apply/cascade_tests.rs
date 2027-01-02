//! When an event of a Category or an option leaves its items alone.
use super::*;
use crate::{
    Status,
    apply::{Reply, apply},
};
use serde_json::Value;

struct Store {
    slices: bool,
    stored: Option<[&'static str; 3]>,
    /// Whether a Blueprint allows the option, and whether it is stored as given.
    option: (bool, bool),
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
            sql::ALLOWING if self.option.0 => vec![json!({"blueprint_id":"print"})],
            sql::OPTION_SHOWN if self.option.1 => vec![json!({"option_id":"mint"})],
            sql::BY_CATEGORY | sql::BY_BLUEPRINT => vec![json!({"catalog_item_id":"gone"})],
            sql::LISTED_BY_DIMENSION => vec![json!({"catalog_item_id":"gone","blueprint_id":"b"})],
            sql::BLUEPRINT_SHOWN if self.stored.is_some() => vec![json!({"blueprint_id":"b"})],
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
        option: (true, true),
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

/// The outcome of a revision of the option "mint", and whether it looked for its items.
fn option_fans_out(store: &mut Store) -> (Outcome, bool) {
    let plan = Plan {
        id: "grade".into(),
        recorded_at: "at".into(),
        write: Write::UpsertOption {
            option_id: "mint".into(),
            code: "mint".into(),
            label: "Mint".into(),
            display_order: 1,
            numeric_value: Some(9.5),
            status: "active".into(),
            applies_when: Some(json!([])),
        },
    };
    let outcome = apply(store, &plan, false).unwrap();
    let at = |text| store.seen.iter().position(|sql| *sql == text);
    assert!(at(sql::OPTION_WITH_APPLICABILITY).is_some());
    assert!(at(sql::OPTION_SHOWN) < at(sql::OPTION_WITH_APPLICABILITY));
    (outcome, at(sql::LISTED_BY_DIMENSION).is_some())
}

#[test]
fn an_option_refreshes_the_items_that_show_it_when_that_changes() {
    for (option, fans_out) in [
        ((true, false), true),
        ((true, true), false),
        ((false, false), false),
        ((false, true), false),
    ] {
        let mut store = Store { option, ..store() };
        assert_eq!(option_fans_out(&mut store), (Outcome::Complete, fans_out));
        let (cursor, _) = store.saved.pop().unwrap();
        assert!(cursor.completed && store.saved.is_empty());
    }
}

#[test]
fn a_started_fan_out_ends_only_for_an_option_no_blueprint_allows() {
    let cursor = |completed| Cursor {
        cursor_id: Some("earlier".to_owned()),
        completed,
        started: true,
    };
    for (option, fans_out) in [((false, false), false), ((true, true), true)] {
        let mut started = Store {
            option,
            cursor: cursor(false),
            ..store()
        };
        assert_eq!(option_fans_out(&mut started), (Outcome::Complete, fans_out));
        assert!(started.saved.pop().unwrap().0.completed);
    }
    let mut ended = Store {
        option: (false, false),
        cursor: cursor(true),
        ..store()
    };
    assert_eq!(option_fans_out(&mut ended), (Outcome::Complete, false));
    assert!(ended.saved.is_empty());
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

#[test]
fn a_blueprint_refreshes_its_items_in_full_for_a_new_name_only() {
    for stored in [None, Some(["Print", "", ""])] {
        let mut store = Store { stored, ..store() };
        let plan = Plan {
            id: "b".into(),
            recorded_at: "at".into(),
            write: Write::ReviseBlueprint("Print".into()),
        };
        assert_eq!(apply(&mut store, &plan, false), Ok(Outcome::Complete));
        let at = |text| store.seen.iter().position(|sql| *sql == text);
        assert!(at(sql::BLUEPRINT_SHOWN) < at(sql::BLUEPRINT));
        assert_eq!(at(sql::BY_BLUEPRINT).is_some(), stored.is_none());
        assert!(at(sql::LISTED_BY_BLUEPRINT).is_none());
    }
}

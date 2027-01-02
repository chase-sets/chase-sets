//! Events that change only the list of options an item's row has.
use super::*;
use crate::{
    Plan,
    apply::{Reply, Turn, apply_in_run},
    structures::DimensionRule,
};
use serde_json::Value;

#[derive(Default)]
struct Store {
    items: Vec<(String, &'static str)>,
    cursor: Cursor,
    allowance: usize,
    seen: Vec<&'static str>,
    written: Vec<Vec<Value>>,
    saved: Vec<(Option<String>, bool, usize)>,
}

impl Transaction for Store {
    type Error = ();
    fn query(&mut self, sql: &'static str, binds: &[Value]) -> Result<Reply, ()> {
        self.seen.push(sql);
        let rows = match sql {
            sql::LISTED_BY_BLUEPRINT | sql::LISTED_BY_DIMENSION => self
                .items
                .iter()
                .map(|(item, of)| json!({"catalog_item_id":item,"blueprint_id":of}))
                .collect(),
            sql::OPTIONS if binds[0] == json!("graded") => vec![json!({
                "dimension_id":"grade","dimension_name":"Grade","value_kind":"ordered",
                "option_id":"g9","option_label":"9","blueprint_display_order":0,
                "option_display_order":1,"numeric_value":"9.0"
            })],
            sql::LISTS => {
                self.written.push(binds.to_vec());
                vec![]
            }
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
        assert!(cursor.started || cursor.completed);
        self.saved
            .push((cursor.cursor_id, cursor.completed, refreshed));
        Ok(())
    }
    fn allowance(&mut self) -> Result<usize, ()> {
        Ok(self.allowance)
    }
    fn in_slices(&self) -> bool {
        true
    }
    fn now(&mut self) -> Result<String, ()> {
        panic!()
    }
}

fn store(items: usize) -> Store {
    Store {
        items: (0..items)
            .rev()
            .map(|n| (format!("i{n:04}"), "graded"))
            .collect(),
        allowance: BUDGET,
        ..Store::default()
    }
}

fn set_rules(store: &mut Store, turn: Turn) -> Outcome {
    let rule = DimensionRule {
        dimension_id: "grade".into(),
        required: false,
        allowed_option_ids: vec!["g9".into()],
        applies_when: vec![],
        display_order: 0,
    };
    let plan = Plan {
        id: "graded".into(),
        recorded_at: "at".into(),
        write: Write::ReplaceDimensions(vec![rule]),
    };
    let outcome = apply_in_run(store, &plan, false, turn).unwrap();
    assert!(store.seen.contains(&sql::RULE));
    outcome
}

#[test]
fn rows_take_the_list_of_their_own_blueprint_and_nothing_else() {
    let mut store = Store {
        items: [
            ("\u{e000}", "graded"),
            ("\u{10000}", "plain"),
            ("a", "graded"),
        ]
        .map(|(item, of)| (item.to_owned(), of))
        .into(),
        ..store(0)
    };
    let plan = Plan {
        id: "grade".into(),
        recorded_at: "at".into(),
        write: Write::UpsertDimension {
            name: "Grade".into(),
            value_kind: "ordered".into(),
        },
    };
    let outcome = apply_in_run(&mut store, &plan, false, Turn::default());
    assert_eq!(outcome, Ok(Outcome::Complete));
    assert!(store.seen.contains(&sql::LISTED_BY_DIMENSION));
    assert!(!store.seen.contains(&sql::SLICE_UPSERT));
    let [written] = &store.written[..] else {
        panic!("one statement")
    };
    assert_eq!(written[0], json!(["a", "\u{10000}", "\u{e000}"]));
    assert_eq!(written[1], json!(["graded", "plain", "graded"]));
    let lists: HashMap<_, _> = written[2]
        .as_array()
        .unwrap()
        .iter()
        .zip(written[3].as_array().unwrap())
        .map(|(id, list)| (id.as_str().unwrap(), list.as_str().unwrap()))
        .collect();
    assert_eq!(lists["plain"], "[]");
    assert!(lists["graded"].contains(r#""optionId":"g9""#));
    assert_eq!(store.saved, [(Some("\u{e000}".into()), true, 1)]);
}

#[test]
fn a_pass_takes_ten_rows_for_an_item_of_its_budget_and_goes_on_from_the_cursor() {
    let mut first = store(5_001);
    let refreshed = BUDGET;
    assert_eq!(
        set_rules(&mut first, Turn::default()),
        Outcome::Partial { refreshed }
    );
    assert_eq!(first.saved, [(Some("i4999".into()), false, BUDGET)]);
    assert_eq!(first.written.len(), 100);

    let mut next = Store {
        cursor: Cursor {
            cursor_id: Some("i4999".into()),
            completed: false,
            started: true,
        },
        ..store(5_001)
    };
    assert_eq!(set_rules(&mut next, Turn::default()), Outcome::Complete);
    assert_eq!(next.written[0][0], json!(["i5000"]));
    assert_eq!(next.saved, [(Some("i5000".into()), true, 1)]);

    let mut full = Store {
        allowance: 0,
        ..store(2)
    };
    let refreshed = 0;
    assert_eq!(
        set_rules(&mut full, Turn::default()),
        Outcome::Partial { refreshed }
    );
    assert!(full.written.is_empty());
    assert_eq!(full.saved, [(None, false, 0)]);
}

#[test]
fn rules_that_are_set_again_later_leave_the_rows_to_that() {
    let cursors = [(None, false), (Some("i0000".to_owned()), true)];
    for (cursor_id, started) in cursors {
        let mut store = Store {
            cursor: Cursor {
                cursor_id: cursor_id.clone(),
                completed: false,
                started,
            },
            ..store(3)
        };
        let turn = Turn {
            passes_on: true,
            ..Turn::default()
        };
        assert_eq!(set_rules(&mut store, turn), Outcome::Complete);
        assert!(!store.seen.contains(&sql::LISTED_BY_BLUEPRINT));
        assert_eq!(store.saved, [(cursor_id, true, 0)]);
    }
}

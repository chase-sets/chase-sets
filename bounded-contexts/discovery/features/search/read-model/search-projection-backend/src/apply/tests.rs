use super::*;
use crate::{CatalogTransportEvent, Write};

#[derive(Default)]
struct Fake {
    seen: Vec<&'static str>,
    applied: usize,
    override_row: Option<(&'static str, Value)>,
    numbers: Vec<Value>,
    fan_out: usize,
    allowance: Option<usize>,
    saved: Vec<(Option<String>, bool, usize)>,
}

impl Transaction for Fake {
    type Error = ();
    fn query(&mut self, sql: &'static str, binds: &[Value]) -> Result<Reply, ()> {
        self.seen.push(sql);
        match sql {
            sql::OPTION => self.numbers.push(binds[5].clone()),
            sql::LINE => self.numbers.push(binds[6].clone()),
            _ => (),
        }
        let rows = match (sql, &self.override_row) {
            (_, Some((query, row))) if sql == *query => vec![row.clone()],
            (sql::ITEM, _) => {
                let fixture: Value = serde_json::from_str(
                    include_str!("../../document-binds.ndjson")
                        .lines()
                        .nth(1)
                        .unwrap(),
                )
                .unwrap();
                vec![fixture["item"].clone()]
            }
            (sql::CATEGORY_SLUG, _) => vec![json!({"slug":"old"})],
            (sql::BY_CATEGORY, _) => (0..self.fan_out)
                .map(|n| json!({"catalog_item_id": format!("i{n:03}")}))
                .collect(),
            _ => vec![],
        };
        Ok(Reply {
            rows,
            count: self.applied,
        })
    }
    fn now(&mut self) -> Result<String, ()> {
        panic!()
    }
    fn load_cursor(&mut self) -> Result<Cursor, ()> {
        Ok(Cursor::default())
    }
    fn save_cursor(&mut self, cursor: Cursor, refreshed: usize) -> Result<(), ()> {
        self.saved
            .push((cursor.cursor_id, cursor.completed, refreshed));
        Ok(())
    }
    fn allowance(&mut self) -> Result<usize, ()> {
        Ok(self.allowance.unwrap_or(BUDGET))
    }
}

fn category_revision() -> Plan {
    Plan {
        id: "category".into(),
        recorded_at: "at".into(),
        write: Write::UpsertCategory {
            name: "new".into(),
            slug: "new".into(),
            position: 123,
            revision: true,
        },
    }
}

#[test]
fn a_chunk_larger_than_the_allowance_is_left_whole_and_unrefreshed() {
    let mut tx = Fake {
        fan_out: 3,
        allowance: Some(2),
        ..Fake::default()
    };
    assert_eq!(
        apply(&mut tx, &category_revision(), false).unwrap(),
        Outcome::Partial { refreshed: 0 }
    );
    assert_eq!(tx.saved, vec![(None, false, 0)]);
    assert!(!tx.seen.contains(&sql::REPAIR), "refreshed before refusing");

    let mut tx = Fake {
        fan_out: 3,
        allowance: Some(3),
        ..Fake::default()
    };
    assert_eq!(
        apply(&mut tx, &category_revision(), false).unwrap(),
        Outcome::Complete
    );
    assert_eq!(tx.saved, vec![(Some("i002".into()), true, 3)]);
    assert!(tx.seen.contains(&sql::REPAIR));

    let mut tx = Fake {
        allowance: Some(0),
        ..Fake::default()
    };
    assert_eq!(
        apply(&mut tx, &category_revision(), false).unwrap(),
        Outcome::Complete
    );
    assert_eq!(tx.saved, vec![(None, true, 0)]);
}

#[test]
fn stale_upserts_cannot_replace_terms_or_claim_a_redirect() {
    for applied in [0, 1] {
        let mut tx = Fake {
            applied,
            ..Fake::default()
        };
        Pass {
            tx: &mut tx,
            aliases: false,
        }
        .refresh("box", false)
        .unwrap();
        assert!(tx.seen.contains(&sql::REPAIR));
        assert!(tx.seen.contains(&sql::UPSERT));
        assert_eq!(tx.seen.contains(&sql::TERMS), applied == 1);
        // Only a live row the upsert wrote refreshes its market signals, after its terms.
        assert_eq!(tx.seen.contains(&sql::MARKET), applied == 1);
        if applied == 1 {
            let at = |s| tx.seen.iter().position(|&q| q == s).unwrap();
            assert!(at(sql::MARKET_LOCK) < at(sql::UPSERT));
            assert!(at(sql::TERMS) < at(sql::MARKET));
        }
        assert!(tx.seen.contains(&sql::MARKET_LOCK));
        let mut shadow = Fake {
            applied,
            ..Fake::default()
        };
        Pass {
            tx: &mut shadow,
            aliases: false,
        }
        .rebuild_item("box")
        .unwrap();
        assert!(shadow.seen.contains(&sql::SHADOW_UPSERT));
        assert!(!shadow.seen.contains(&sql::MARKET));
        assert!(!shadow.seen.contains(&sql::MARKET_LOCK));
        let plan = Plan {
            id: "category".into(),
            recorded_at: "at".into(),
            write: Write::UpsertCategory {
                name: "new".into(),
                slug: "new".into(),
                position: 123,
                revision: true,
            },
        };
        apply(&mut tx, &plan, false).unwrap();
        assert_eq!(tx.seen.contains(&sql::REDIRECT), applied == 1);
        assert!(tx.seen.contains(&sql::BY_CATEGORY));
    }
}

#[test]
fn a_fact_of_a_run_leaves_only_the_items_own_row_to_the_next() {
    let seen = |kind: &str, turn| {
        let mut tx = Fake::default();
        let plan = oracle_plan(kind);
        assert_eq!(
            apply_in_run(&mut tx, &plan, false, turn),
            Ok(Outcome::Complete)
        );
        tx.seen
    };
    let leaves = Turn {
        leaves: true,
        ..Turn::default()
    };
    assert_eq!(seen("catalog.catalog-item.tags-set", leaves), [sql::TAGS]);
    // The lines of what contains the item keep the time of the fact that wrote them.
    assert_eq!(
        seen("catalog.catalog-item.published", leaves),
        [sql::ITEM_STATUS, sql::ITEM, sql::UPDATE_LINES]
    );
    let settles = seen(
        "catalog.catalog-item.tags-set",
        Turn {
            settles: true,
            ..Turn::default()
        },
    );
    let writes: Vec<_> = settles
        .into_iter()
        .filter(|sql| [sql::UPSERT, sql::TAGS].contains(sql))
        .collect();
    assert_eq!(writes, [sql::UPSERT, sql::TAGS, sql::UPSERT]);
}

fn oracle_plan(kind: &str) -> Plan {
    include_str!("../../handler-binds.ndjson")
        .lines()
        .map(|line| serde_json::from_str::<CatalogTransportEvent>(line).unwrap())
        .find(|event| event.event_type == kind)
        .unwrap()
        .plan()
        .unwrap()
}

#[test]
fn transaction_records_require_named_properties() {
    fn check<R: DeserializeOwned>(named: Value, positional: Value) {
        assert!(serde_json::from_value::<R>(named).is_ok());
        assert!(serde_json::from_value::<R>(positional).is_err());
    }
    check::<Reply>(json!({"rows":[], "count":1}), json!([[], 1]));
    check::<Cursor>(
        json!({"cursorId":"a", "completed":true}),
        json!(["a", true]),
    );
    check::<cascade::Item>(json!({"catalog_item_id":"a"}), json!(["a"]));
    check::<cascade::Related>(json!({"reference_record_id":"r"}), json!(["r"]));
    check::<refresh::Container>(json!({"container_catalog_item_id":"c"}), json!(["c"]));
    for row in [json!(["old"]), json!({}), json!({"slug":null})] {
        let mut tx = Fake {
            override_row: Some((sql::CATEGORY_SLUG, row)),
            ..Fake::default()
        };
        let plan = oracle_plan("catalog.category.revised");
        assert_eq!(apply(&mut tx, &plan, false), Err(Error::InvalidRow));
        assert_eq!(tx.seen, [sql::CATEGORY_SLUG]);
    }
}

#[test]
fn transaction_binds_match_js_without_numeric_equality_fallback() {
    let mut tx = Fake::default();
    let mut pass = Pass {
        tx: &mut tx,
        aliases: false,
    };
    let mut option = oracle_plan("catalog.dimension.option-added");
    let set_value = |option: &mut Plan, value| {
        let Write::UpsertOption { numeric_value, .. } = &mut option.write else {
            unreachable!()
        };
        *numeric_value = value;
    };
    for value in [None, Some(1.0), Some(-0.0)] {
        set_value(&mut option, value);
        pass.mutate(&option).unwrap();
    }
    assert_eq!(pass.tx.numbers, [Value::Null, json!(1), json!(0)]);
    pass.tx.numbers.clear();
    pass.mutate(&oracle_plan("catalog.product-contents.resolved"))
        .unwrap();
    assert_eq!(
        pass.tx.numbers,
        [json!(1), json!(0), json!(0.2), json!(0.65)]
    );
    set_value(&mut option, Some(f64::NAN));
    assert_eq!(pass.mutate(&option), Err(Error::InvalidNumber));
}

#[test]
fn inherited_translation_refusal_keeps_its_apply_stage() {
    let fixture: Value = serde_json::from_str(
        include_str!("../../document-binds.ndjson")
            .lines()
            .nth(1)
            .unwrap(),
    )
    .unwrap();
    let mut row = fixture["item"].clone();
    row["status"] = json!("active");
    row["title_i18n"] = json!({"defaultLocale":"map","values":["first"]});
    let mut tx = Fake {
        override_row: Some((sql::ITEM, row)),
        ..Fake::default()
    };
    let reason = || DecodeError::InvalidPayload("defaultLocale");
    let plan = oracle_plan("catalog.product-contents.resolved");
    assert_eq!(apply(&mut tx, &plan, false), Err(Error::Content(reason())));
    assert!(!tx.seen.contains(&sql::LINE));
    let mut pass = Pass {
        tx: &mut tx,
        aliases: false,
    };
    assert_eq!(pass.refresh("box", true), Err(Error::Document(reason())));
    assert!(!tx.seen.contains(&sql::UPSERT));
    assert!(!tx.seen.contains(&sql::UPDATE_LINES));
}

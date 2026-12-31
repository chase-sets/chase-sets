//! The same items through both paths: every bind and every order must agree.
use super::*;
use crate::apply::{Cursor, Outcome, Reply, apply};
use crate::{Plan, Write};
use std::cell::Cell;

#[derive(Default)]
struct Store {
    slices: bool,
    items: Vec<Value>,
    references: Vec<Value>,
    /// Rows the source guard refuses, as after a newer item fact.
    stale: Vec<&'static str>,
    seen: Vec<&'static str>,
    locks: Vec<Value>,
    rows: Vec<Vec<Value>>,
    terms: Vec<(Value, Value)>,
    market: Vec<Value>,
    removed: Vec<Value>,
    largest: usize,
    saved: Cell<usize>,
}

fn named(rows: &[Value], key: &str, ids: &Value) -> Vec<Value> {
    let ids = ids.as_array().unwrap();
    // The database promises no order, so give back the last one first.
    rows.iter()
        .rev()
        .filter(|row| ids.contains(&row[key]))
        .cloned()
        .collect()
}

impl Store {
    fn written(&self, id: &Value) -> bool {
        !self.stale.iter().any(|stale| *id == json!(stale))
    }
}

impl Transaction for Store {
    type Error = ();
    fn query(&mut self, sql: &'static str, binds: &[Value]) -> Result<Reply, ()> {
        self.seen.push(sql);
        let one = |v: &Value| json!([v]);
        let rows = match sql {
            sql::BY_CATEGORY => self
                .items
                .iter()
                .map(|i| json!({"catalog_item_id": i["catalog_item_id"]}))
                .chain([json!({"catalog_item_id": "gone"})])
                .collect(),
            sql::ITEM => named(&self.items, "catalog_item_id", &one(&binds[0])),
            sql::SLICE_ITEMS => named(&self.items, "catalog_item_id", &binds[0]),
            sql::FIELDS => named(
                &[
                    json!({"field_id":"number","key":"card-number","name":"Number","value_type":"text","filterable":true}),
                    json!({"field_id":"set","key":"set","name":"Set","value_type":"reference","filterable":true}),
                ],
                "field_id",
                &binds[0],
            ),
            sql::REFERENCES => named(&self.references, "reference_record_id", &binds[0]),
            sql::CATEGORIES => named(
                &[
                    json!({"category_id":"cards","name":"Cards","slug":"cards"}),
                    json!({"category_id":"other","name":"Other","slug":"other"}),
                ],
                "category_id",
                &binds[0],
            ),
            sql::BLUEPRINT_NAMES => named(
                &[json!({"id":"print","name":"Print"}), json!({"id":"box","name":"Box"})],
                "id",
                &binds[0],
            ),
            sql::OPTIONS => ["second", "first"]
                .map(|option| {
                    json!({"dimension_id":"grade","dimension_name":"Grade","value_kind":"ordered",
                        "option_id":format!("{option}-{}", binds[0].as_str().unwrap()),"option_label":option,
                        "blueprint_display_order":0,"option_display_order":1,"numeric_value":null})
                })
                .into(),
            sql::CONTENTS if binds[0] == json!("box-1") => ["b", "a"]
                .map(|t| json!({"content_search_text":t,"content_search_text_simple":t}))
                .into(),
            sql::SLICE_CONTAINERS => vec![json!({"container_catalog_item_id":"box-1"})],
            sql::MARKET_LOCK => {
                self.locks.push(binds[0].clone());
                vec![]
            }
            sql::SLICE_LOCKS => {
                self.locks.extend(binds[0].as_array().unwrap().iter().cloned());
                vec![]
            }
            sql::UPSERT => {
                self.rows.push(binds.to_vec());
                let count = usize::from(self.written(&binds[0]));
                return Ok(Reply { rows: vec![], count });
            }
            sql::SLICE_UPSERT => {
                let ids = binds[0].as_array().unwrap();
                self.largest = self.largest.max(ids.len());
                for row in 0..ids.len() {
                    let row = binds.iter().map(|column| column[row].clone()).collect();
                    self.rows.push(row);
                }
                ids.iter()
                    .filter(|id| self.written(id))
                    .map(|id| json!({"catalog_item_id":id}))
                    .collect()
            }
            sql::TERMS => {
                let owned = binds[1].as_array().unwrap().iter();
                self.terms.extend(owned.map(|term| (binds[0].clone(), term.clone())));
                vec![]
            }
            sql::SLICE_TERMS => {
                let [_, owners, words] = binds else { panic!() };
                let pairs = owners.as_array().unwrap().iter().zip(words.as_array().unwrap());
                self.terms.extend(pairs.map(|(owner, term)| (owner.clone(), term.clone())));
                vec![]
            }
            sql::MARKET => {
                self.market.push(binds[0].clone());
                vec![]
            }
            sql::SLICE_MARKET => {
                self.market.extend(binds[0].as_array().unwrap().iter().cloned());
                vec![]
            }
            sql::MISSING | sql::ARCHIVED | sql::REPAIR => {
                self.removed.push(binds[0].clone());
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
        Ok(Cursor::default())
    }
    fn save_cursor(&mut self, _: Cursor, refreshed: usize) -> Result<(), ()> {
        self.saved.set(refreshed);
        Ok(())
    }
    fn in_slices(&self) -> bool {
        self.slices
    }
    fn now(&mut self) -> Result<String, ()> {
        panic!()
    }
}

fn item(id: &str, blueprint: Option<&str>, categories: Value, fields: Value) -> Value {
    let title = format!("Title {id}");
    json!({"catalog_item_id":id,"slug":id,"language_code":"en","title":title,
        "title_i18n":{"defaultLocale":"en","values":{"en":title}},"subtitle":null,"subtitle_i18n":null,
        "display_badges":[],"description":"","description_i18n":{"defaultLocale":"en","values":{}},
        "blueprint_id":blueprint,"status":"active","field_values":fields,"category_ids":categories,
        "tags":["tag"],"image_urls":[],"product_asset_sets":[],"image_fallback":null,"resolved_aliases":{},
        "updated_at":"2026-01-01T00:00:00.000Z"})
}

fn reference(id: &str, next: Option<&str>) -> Value {
    let edges: Vec<_> = next
        .map(|id| json!({"relationshipType":"in","referenceId":id}))
        .into_iter()
        .collect();
    json!({"reference_record_id":id,"type_key":"set","key":id,"name":format!("Record {id}"),
        "attributes":{"code":id},"relationships":edges})
}

fn revision() -> Plan {
    Plan {
        id: "cards".into(),
        recorded_at: "at".into(),
        write: Write::UpsertCategory {
            name: "Cards".into(),
            slug: "cards".into(),
            position: 9,
            revision: true,
        },
    }
}

fn fan_out(slices: bool, items: Vec<Value>, stale: Vec<&'static str>) -> Store {
    // A chain longer than the four edges a document follows, entered at its
    // start by one item and in its middle by another.
    let chain = ["r0", "r1", "r2", "r3", "r4", "r5", "r6", "r7"];
    let mut store = Store {
        slices,
        items,
        stale,
        references: (0..chain.len())
            .map(|at| reference(chain[at], chain.get(at + 1).copied()))
            .collect(),
        ..Store::default()
    };
    assert_eq!(
        apply(&mut store, &revision(), false).unwrap(),
        Outcome::Complete
    );
    store
}

fn agree(items: Vec<Value>, stale: Vec<&'static str>) -> Store {
    let one = fan_out(false, items.clone(), stale.clone());
    let all = fan_out(true, items, stale);
    assert_eq!(all.rows, one.rows);
    assert_eq!(all.terms, one.terms);
    assert_eq!(all.locks, one.locks);
    assert_eq!(all.market, one.market);
    assert_eq!(all.removed, one.removed);
    assert_eq!(all.saved, one.saved);
    assert!(!one.seen.contains(&sql::SLICE_UPSERT));
    all
}

#[test]
fn a_slice_writes_what_its_items_would_one_by_one() {
    let entry = |id: &str| json!([{"fieldId":"set","value":{"referenceId":id}},{"fieldId":"number","value":"7"}]);
    let mut archived = item("e-archived", Some("print"), json!(["cards"]), json!([]));
    archived["status"] = json!("archived");
    let mut draft = item("f-draft", None, json!(["cards", "nameless"]), json!([]));
    draft["status"] = json!("draft");
    let items = vec![
        item("a", Some("print"), json!(["other", "cards"]), entry("r0")),
        item("b", Some("box"), json!(["cards"]), entry("r3")),
        item("box-1", Some("print"), json!(["cards"]), entry("absent")),
        item(
            "c-twice",
            Some("print"),
            json!(["cards", "cards"]),
            entry("r1"),
        ),
        item("d-stale", Some("box"), json!(["cards"]), entry("r2")),
        archived,
        draft,
        item(
            "g",
            Some(""),
            json!(["cards"]),
            json!([{"fieldId":"unknown"}]),
        ),
    ];
    let all = agree(items, vec!["d-stale"]);
    assert_eq!(all.rows.len(), 7);
    assert_eq!(
        all.removed,
        [json!("c-twice"), json!("e-archived"), json!("gone")]
    );
    assert!(!all.market.contains(&json!("d-stale")));
    assert!(!all.terms.iter().any(|(id, _)| *id == json!("d-stale")));
}

#[test]
fn a_slice_needs_a_few_dozen_statements() {
    let items: Vec<_> = (0..499)
        .map(|n| {
            let set = json!([{"fieldId":"set","value":{"referenceId":format!("r{}", n % 8)}}]);
            item(&format!("i{n:03}"), Some("print"), json!(["cards"]), set)
        })
        .collect();
    let all = agree(items, vec![]);
    assert_eq!(all.largest, ITEMS);
    assert!(all.seen.len() < 60, "{} statements", all.seen.len());
}

#[test]
fn large_documents_are_written_in_smaller_statements() {
    let items: Vec<_> = (0..20)
        .map(|n| {
            let mut large = item(&format!("i{n:02}"), None, json!(["cards"]), json!([]));
            large["description"] = json!("word ".repeat(20_000));
            large
        })
        .collect();
    let all = agree(items, vec![]);
    // Each document holds its description in several texts.
    assert!(all.largest < 5, "{} rows", all.largest);
}

#[test]
fn a_refused_document_fails_both_paths_alike_and_writes_nothing_after_it() {
    let items = || {
        let mut refused = item("b", None, json!(["cards"]), json!([]));
        refused["title_i18n"] = json!({"defaultLocale":"map","values":["first"]});
        vec![item("a", None, json!(["cards"]), json!([])), refused]
    };
    for slices in [false, true] {
        let mut store = Store {
            slices,
            items: items(),
            ..Store::default()
        };
        assert!(matches!(
            apply(&mut store, &revision(), false),
            Err(Error::Document(_))
        ));
        assert!(!store.rows.iter().any(|row| row[0] == json!("b")));
        assert_eq!(store.saved.get(), 0);
    }
}

#[test]
fn the_market_statements_are_one_items_for_each_of_a_slice() {
    let one = sql::SLICE_MARKET
        .replace(
            "FROM unnest($1::text[]) AS target(catalog_item_id)\n     CROSS JOIN LATERAL (",
            "FROM (",
        )
        .replace("= target.catalog_item_id", "= $1");
    assert_eq!(one, sql::MARKET);
    let key = "pg_advisory_xact_lock(hashtextextended('discovery-search-market-signals:' || ";
    assert!(sql::MARKET_LOCK.contains(key) && sql::SLICE_LOCKS.contains(key));
}

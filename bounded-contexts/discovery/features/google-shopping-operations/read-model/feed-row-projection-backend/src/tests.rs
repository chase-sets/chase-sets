use crate::apply::{self, BUDGET, Cursor, Error, Outcome, Reply, Transaction, sql};
use crate::row::{self, Facts, RowError};
use crate::{DecodeError, indexing_enabled, plan};
use serde_json::{Value, json};

const FIXTURES: &str = include_str!("../feed-row-binds.ndjson");

/// Serves listing ids and facts rows the way the database would, and records
/// the statements' binds in the incumbent recorder's shape.
#[derive(Default)]
struct Fake {
    listings: Vec<String>,
    facts: Vec<Value>,
    writes: Vec<Value>,
    cursor: Cursor,
    saved: Vec<(Cursor, usize)>,
    allowance: usize,
}

impl Transaction for Fake {
    type Error = ();
    fn query(&mut self, sql: &'static str, binds: &[Value]) -> Result<Reply, ()> {
        let tagged = |tag: &str| {
            let mut row = vec![json!(tag)];
            row.extend_from_slice(binds);
            Value::Array(row)
        };
        let rows = match sql {
            sql::AFFECTED => {
                self.writes.push(json!(["affected", binds[0]]));
                let after = binds[1].as_str();
                let limit = binds[2].as_u64().ok_or(())? as usize;
                let mut ids: Vec<_> = self
                    .listings
                    .iter()
                    .filter(|id| after.is_none_or(|after| id.as_str() > after))
                    .cloned()
                    .collect();
                ids.sort();
                ids.truncate(limit);
                ids.into_iter()
                    .map(|id| json!({ "listing_id": id }))
                    .collect()
            }
            sql::FACTS => self
                .facts
                .iter()
                .filter(|row| row["listing_id"] == binds[0])
                .cloned()
                .collect(),
            sql::UPSERT => {
                self.writes.push(tagged("upsert"));
                vec![]
            }
            sql::ENQUEUE => {
                self.writes.push(tagged("enqueue"));
                vec![]
            }
            _ => return Err(()),
        };
        Ok(Reply { rows })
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
}

fn fake(listings: Vec<String>, facts: Vec<Value>) -> Fake {
    Fake {
        listings,
        facts,
        allowance: BUDGET,
        ..Fake::default()
    }
}

#[test]
fn replays_every_incumbent_write() {
    let mut count = 0;
    for line in FIXTURES.lines() {
        let record: Value = serde_json::from_str(line).unwrap();
        let name = record["name"].as_str().unwrap();
        let plan = plan(&record["event"]).unwrap_or_else(|e| panic!("{name}: {e:?}"));
        let listings = record["listings"]
            .as_array()
            .unwrap()
            .iter()
            .map(|id| id.as_str().unwrap().to_owned())
            .collect();
        let mut tx = fake(listings, record["facts"].as_array().unwrap().clone());
        let indexing = record["indexing"].as_bool().unwrap();
        let result = apply::apply(&mut tx, &plan, indexing);
        if record["throws"] == json!(true) {
            assert!(matches!(result, Err(Error::Row(_))), "{name}: {result:?}");
        } else {
            assert_eq!(result, Ok(Outcome::Complete), "{name}");
            assert_eq!(Value::Array(tx.writes), record["writes"], "{name}");
            let last = tx.listings.iter().max().cloned();
            assert_eq!(tx.saved.len(), 1, "{name}");
            assert_eq!(
                tx.saved[0].0,
                Cursor {
                    cursor_id: last,
                    completed: true
                },
                "{name}"
            );
        }
        count += 1;
    }
    assert!(count >= 60, "{count} fixtures");
}

#[test]
fn pages_a_large_item_under_the_budget_and_resumes_after_the_cursor() {
    let base: Value =
        serde_json::from_str::<Value>(FIXTURES.lines().next().unwrap()).unwrap()["facts"][0]
            .clone();
    let ids: Vec<String> = (0..=BUDGET).rev().map(|n| format!("lst_{n:04}")).collect();
    let facts = ids
        .iter()
        .map(|id| {
            let mut row = base.clone();
            row["listing_id"] = json!(id);
            row
        })
        .collect::<Vec<_>>();
    let plan = plan(&json!({
        "type": "catalog.catalog-item.published",
        "streamId": "catalog.item-item_1",
        "timing": { "recordedAt": "2026-03-04T05:06:07.089Z" },
    }))
    .unwrap();

    let mut first = fake(ids.clone(), facts.clone());
    assert_eq!(
        apply::apply(&mut first, &plan, true),
        Ok(Outcome::Partial { refreshed: BUDGET })
    );
    let (cursor, refreshed) = first.saved.pop().unwrap();
    assert_eq!(refreshed, BUDGET);
    assert_eq!(
        cursor,
        Cursor {
            cursor_id: Some("lst_0499".into()),
            completed: false
        }
    );

    let mut second = fake(ids.clone(), facts.clone());
    second.cursor = cursor;
    assert_eq!(
        apply::apply(&mut second, &plan, true),
        Ok(Outcome::Complete)
    );
    assert_eq!(second.writes.len(), 3);
    assert_eq!(second.writes[1][2], json!("lst_0500"));
    assert_eq!(
        second.saved,
        vec![(
            Cursor {
                cursor_id: Some("lst_0500".into()),
                completed: true
            },
            1
        )]
    );

    // A chunk larger than the remaining allowance is left whole.
    let mut cramped = fake(ids.clone(), facts.clone());
    cramped.allowance = BUDGET - 1;
    assert_eq!(
        apply::apply(&mut cramped, &plan, true),
        Ok(Outcome::Partial { refreshed: 0 })
    );
    assert_eq!(cramped.writes.len(), 1);
    assert_eq!(cramped.saved, vec![(Cursor::default(), 0)]);

    // A completed site is not revisited.
    let mut done = fake(ids, facts);
    done.cursor = Cursor {
        cursor_id: Some("x".into()),
        completed: true,
    };
    assert_eq!(apply::apply(&mut done, &plan, true), Ok(Outcome::Complete));
    assert!(done.writes.is_empty() && done.saved.is_empty());
}

#[test]
fn refuses_events_the_incumbent_would_misbind_or_reject() {
    let event = |kind: &str, stream: Value, data: Value| {
        json!({
            "type": format!("catalog.catalog-item.{kind}"),
            "streamId": stream,
            "data": data,
            "timing": { "recordedAt": "2026-03-04T05:06:07.089Z" },
        })
    };
    let item = json!("catalog.item-i");
    assert_eq!(
        plan(&event("created", item.clone(), json!({ "itemId": 5 }))),
        Err(DecodeError::InvalidPayload("itemId"))
    );
    assert_eq!(
        plan(&event("created", item.clone(), json!(null))),
        Err(DecodeError::InvalidPayload("itemId"))
    );
    assert_eq!(
        plan(&event(
            "display-identity-resolved",
            item.clone(),
            json!({ "itemId": "i" })
        )),
        Err(DecodeError::InvalidPayload("catalogItemId"))
    );
    assert_eq!(
        plan(&event("retired", json!("catalog.items-i"), json!({}))),
        Err(DecodeError::WrongStream)
    );
    assert_eq!(
        plan(&event("retired", json!(null), json!({}))),
        Err(DecodeError::WrongStream)
    );
    assert_eq!(
        plan(&event("tags-set", item.clone(), json!({}))),
        Err(DecodeError::UnknownEvent)
    );
    assert_eq!(
        plan(&json!({ "type": "catalog.catalog-item.retired", "streamId": "catalog.item-i" })),
        Err(DecodeError::InvalidPayload("recordedAt"))
    );
    assert_eq!(
        plan(&json!(["catalog.catalog-item.retired"])),
        Err(DecodeError::InvalidPayload("event"))
    );
    // Stream facts never read their payload.
    let retired = plan(&event("retired", item, json!(7))).unwrap();
    assert_eq!(
        (retired.catalog_item_id.as_str(), retired.reason),
        ("i", "eligibility")
    );
    assert_eq!(crate::EVENT_TYPES.len(), 12);
}

#[test]
fn reads_the_indexing_switch_like_the_worker() {
    for off in ["0", " FALSE ", "no", "Off\u{feff}"] {
        assert!(!indexing_enabled(Some(off)), "{off:?}");
    }
    for on in [
        None,
        Some(""),
        Some("true"),
        Some("disabled"),
        Some("off\u{85}"),
    ] {
        assert!(indexing_enabled(on), "{on:?}");
    }
}

fn base_facts() -> Value {
    serde_json::from_str::<Value>(FIXTURES.lines().next().unwrap()).unwrap()["facts"][0].clone()
}

#[test]
fn refuses_inconsistent_asset_ordering_unvalidated_hosts_and_positional_rows() {
    let mut facts = base_facts();
    let variant = |width: Value| json!({ "role": "catalog-detail", "publicUrl": "https://images.chasesets.com/a.jpg", "width": width });
    let build = |facts: &Value| row::build(&Facts::from_row(facts.clone()).unwrap(), true);
    // "wide" ties both others while they differ: no consistent order exists.
    facts["product_asset_sets"] =
        json!([{ "variants": [variant(json!(300)), variant(json!("wide")), variant(json!(200))] }]);
    assert_eq!(build(&facts), Err(RowError::AssetOrder));
    // Mixed NaN and finite densities within equal widths, likewise.
    let dense = |density: Value| {
        let mut v = variant(json!(300));
        v["density"] = density;
        v
    };
    facts["product_asset_sets"] =
        json!([{ "variants": [dense(json!(1)), dense(json!({})), dense(json!(2))] }]);
    assert_eq!(build(&facts), Err(RowError::AssetOrder));
    // Node does not validate ASCII punycode labels; the url crate does.
    facts["product_asset_sets"] = json!([]);
    facts["image_urls"] = json!(["https://xn--a.com/x"]);
    assert_eq!(build(&facts), Err(RowError::ImageHost));
    facts["image_urls"] = json!(["https://images.chasesets.com/ok.jpg", "https://xn--a.com/x"]);
    assert!(
        build(&facts).is_ok(),
        "an unreached candidate is never parsed"
    );
    let positional = Value::Array(
        base_facts()
            .as_object()
            .unwrap()
            .values()
            .cloned()
            .collect(),
    );
    assert_eq!(Facts::from_row(positional).err(), Some(RowError::Facts));
}
#[test]
fn rejects_a_duplicate_facts_row() {
    let facts = base_facts();
    let mut tx = fake(vec!["lst_1".into()], vec![facts.clone(), facts]);
    assert_eq!(
        apply::refresh_listing(
            &mut tx,
            "lst_1",
            "catalog",
            "2026-03-04T05:06:07.089Z",
            true
        ),
        Err(Error::InvalidRow)
    );
    let mut gone = fake(vec![], vec![]);
    assert_eq!(
        apply::refresh_listing(&mut gone, "lst_1", "catalog", "t", true),
        Ok(false)
    );
    assert!(gone.writes.is_empty());
}

#[test]
fn issues_the_incumbent_statements() {
    let incumbent: Value =
        serde_json::from_str(include_str!("../incumbent-statements.json")).unwrap();
    assert_eq!(incumbent["facts"], json!(sql::FACTS));
    assert_eq!(incumbent["upsert"], json!(sql::UPSERT));
    assert_eq!(incumbent["enqueue"], json!(sql::ENQUEUE));
}

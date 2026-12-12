use super::*;
use crate::Write;

struct Fake {
    seen: Vec<&'static str>,
    applied: usize,
}

impl Transaction for Fake {
    type Error = ();
    fn query(&mut self, sql: &'static str, _: &[Value]) -> Result<Reply, ()> {
        self.seen.push(sql);
        let rows = match sql {
            sql::ITEM => {
                let fixture: Value = serde_json::from_str(
                    include_str!("../../document-binds.ndjson")
                        .lines()
                        .nth(1)
                        .unwrap(),
                )
                .unwrap();
                vec![fixture["item"].clone()]
            }
            sql::CATEGORY_SLUG => vec![json!({"slug":"old"})],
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
    fn save_cursor(&mut self, _: Cursor, _: usize) -> Result<(), ()> {
        Ok(())
    }
}

#[test]
fn stale_upserts_cannot_replace_terms_or_claim_a_redirect() {
    for applied in [0, 1] {
        let mut tx = Fake {
            seen: vec![],
            applied,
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

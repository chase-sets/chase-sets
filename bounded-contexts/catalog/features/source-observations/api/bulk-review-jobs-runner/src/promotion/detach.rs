//! An operator takes keys from an Item: it no longer has them, and imports no longer count them as
//! its own. `detach` of `promotion-target-exclusion.ts`.
use super::{
    Refusal, binding,
    discovery::{Evidence, Reads, discover},
    item::{self, Item, Written},
    keys::Key,
    session::Write,
};
use indexmap::IndexMap;
use serde_json::json;

/// Why a key is taken, as its stream says.
const REASON: &str = "operator-detach-promotion-target-reference";

/// Why nothing is taken from an Item.
#[derive(Debug, Clone, PartialEq)]
pub enum Kept {
    /// There is no such Item.
    Unknown,
    /// A key is another Item's.
    Elsewhere,
    /// An import has begun to write the Item and has not ended.
    Unfinished,
    /// What the Item says of a command.
    Refused(String),
}

/// What is taken from an Item, and what that writes, all of it at once.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Taken {
    pub writes: Vec<Write>,
    /// The keys that imports counted as the Item's.
    pub detached: Vec<Key>,
    /// The keys the Item had.
    pub unlinked: Vec<Key>,
}

/// What it takes to take these keys of items and products from an Item.
pub async fn detach<R: Reads>(
    reads: &mut R,
    item: &str,
    keys: &[Key],
    operation: &str,
) -> Result<Result<Taken, Kept>, R::Error> {
    let mut asked = IndexMap::new();
    for key in keys {
        asked.insert(key.identity()?, key.canonical()?);
    }
    let evidence = discover(reads, asked.values().cloned(), &[item.to_owned()]).await?;
    Ok(taken(&evidence, item, &asked, operation)?)
}

fn taken(
    evidence: &Evidence,
    id: &str,
    asked: &IndexMap<String, Key>,
    operation: &str,
) -> Result<Result<Taken, Kept>, Refusal> {
    let Some(found) = evidence.item(id) else {
        return Ok(Err(Kept::Unknown));
    };
    let history = evidence.item_history(id);
    let mut item = Item::read(history)?;
    let mut events: Vec<Written> = Vec::new();
    let mut taken = Taken::default();
    for (identity, key) in asked {
        let shared = || evidence.shared.get(identity)?.binding.as_ref();
        let bound = evidence.bindings.get(identity).and_then(Option::as_ref);
        if let Some(bound) = bound.or_else(shared) {
            if bound.target != id {
                return Ok(Err(Kept::Elsewhere));
            }
            let is_complete = |execution: &binding::Execution| execution.is_complete(history);
            if !bound.execution.as_ref().is_none_or(is_complete) {
                return Ok(Err(Kept::Unfinished));
            }
            taken.writes.push(release(evidence, key, id, operation)?);
            taken.detached.push(key.clone());
        }
        // Only a reference that reads as this one does.
        if found.keys().any(|held| held == *key) {
            let command = match key {
                Key::Product(_) => "UnlinkExternalProductReference",
                _ => "UnlinkExternalCatalogItemReference",
            };
            let mut command = json!({ "type": command });
            for member in ["providerKey", "externalKey"] {
                command[member] = key.value()[member].clone();
            }
            match item.take(&command) {
                Ok(written) => events.extend(written),
                Err(refusal) => return Ok(Err(Kept::Refused(refusal.words))),
            }
            taken.unlinked.push(key.clone());
        }
    }
    if !events.is_empty() {
        let write = Write {
            stream: format!("{}{id}", item::STREAM),
            expected: history.len(),
            events,
        };
        taken.writes.insert(0, write);
    }
    Ok(Ok(taken))
}

/// What the stream of a key says from now on. A release follows a claim on the same stream, and an
/// older claim can be on another one.
fn release(evidence: &Evidence, key: &Key, from: &str, operation: &str) -> Result<Write, Refusal> {
    let stream = key.stream()?;
    let history = evidence.history(&stream);
    let mut events = Vec::new();
    if binding::fold(&stream, history)?.is_none() {
        let generation = history.len() + 1;
        events.push(binding::bound(key, from, operation, generation, None));
    }
    let generation = history.len() + events.len() + 1;
    events.push(binding::released(key, from, operation, generation, REASON));
    Ok(Write {
        expected: history.len(),
        stream,
        events,
    })
}

#[cfg(test)]
mod tests {
    use super::{
        super::{
            Entry,
            binding::{BOUND, Execution, bound},
            item::tests::{commands, entries},
            keys::Pair,
        },
        *,
    };
    use serde_json::Value;
    use std::{
        collections::HashMap,
        future::Future,
        pin::pin,
        task::{Context, Poll, Waker},
    };

    /// Streams, and which of them name a key.
    #[derive(Default)]
    struct Store {
        streams: HashMap<String, Vec<Entry>>,
        naming: Vec<(Key, String)>,
    }

    impl Reads for Store {
        type Error = Refusal;

        async fn stream(&mut self, stream: &str) -> Result<Vec<Entry>, Refusal> {
            Ok(self.streams.get(stream).cloned().unwrap_or_default())
        }

        async fn locate(&mut self, key: &Key) -> Result<Vec<String>, Refusal> {
            let naming = self.naming.iter().filter(|(named, _)| named == key);
            Ok(naming.map(|(_, stream)| stream.clone()).collect())
        }
    }

    fn pair(external: &str) -> Pair {
        Pair {
            provider: "p".into(),
            external: external.into(),
        }
    }

    fn card() -> Key {
        Key::Item(pair("card-1"))
    }

    fn sku() -> Key {
        Key::Product(pair("sku"))
    }

    /// `cat_1`, which has both keys.
    fn store() -> Store {
        let written = Item::default().decide_all(&commands("cat_1")).unwrap();
        let mut store = Store::default();
        store
            .streams
            .insert("catalog.item-cat_1".into(), entries(written));
        for key in [card(), sku()] {
            store.naming.push((key, "catalog.item-cat_1".into()));
        }
        store
    }

    fn bind(store: &mut Store, key: &Key, to: &str, execution: Option<&Execution>) {
        let bound = bound(key, to, "op_0", 1, execution).stored();
        store.streams.insert(key.stream().unwrap(), vec![bound]);
    }

    /// The store answers at once.
    fn ask(store: &mut Store, item: &str, keys: &[Key]) -> Result<Taken, Kept> {
        let mut asked = pin!(detach(store, item, keys, "op_1"));
        let Poll::Ready(taken) = asked.as_mut().poll(&mut Context::from_waker(Waker::noop()))
        else {
            panic!("the store waited");
        };
        taken.unwrap()
    }

    fn told(write: &Write) -> (&str, usize, Vec<(&str, u64)>) {
        let events = write.events.iter().map(|event| {
            let generation = event.payload.get("generation").and_then(Value::as_u64);
            (event.kind.as_ref(), generation.unwrap_or_default())
        });
        (&write.stream, write.expected, events.collect())
    }

    const ITEM: &str = "catalog.catalog-item.external-catalog-item-reference-unlinked";
    const PRODUCT: &str = "catalog.catalog-item.external-product-reference-unlinked";
    const RELEASED: &str = "catalog.promotion-target.released";

    #[test]
    fn a_key_leaves_its_item_and_its_stream_at_once() {
        let mut store = store();
        bind(&mut store, &card(), "cat_1", None);
        let same = Key::Item(Pair {
            provider: " P ".into(),
            external: "CARD-1".into(),
        });
        let taken = ask(&mut store, "cat_1", &[card(), sku(), same]).unwrap();
        assert_eq!(taken.detached, [card()]);
        assert_eq!(taken.unlinked, [card(), sku()]);
        let held = store.streams["catalog.item-cat_1"].len();
        let stream = card().stream().unwrap();
        let writes: Vec<_> = taken.writes.iter().map(told).collect();
        assert_eq!(
            writes,
            [
                ("catalog.item-cat_1", held, vec![(ITEM, 0), (PRODUCT, 0)]),
                (&*stream, 1, vec![(RELEASED, 2)]),
            ]
        );
        assert_eq!(
            taken.writes[1].events[0].payload,
            json!({
                "version": 2,
                "key": { "level": "item", "providerKey": "p", "externalKey": "card-1" },
                "previousTargetId": "cat_1",
                "operationId": "op_1",
                "generation": 2,
                "reason": REASON,
            })
        );
        // The stream then says that nobody has it.
        let mut after = store.streams[&stream].clone();
        after.extend(taken.writes[1].events.iter().cloned().map(Written::stored));
        assert_eq!(binding::fold(&stream, &after), Ok(None));
    }

    #[test]
    fn an_older_claim_is_repeated_where_it_is_released() {
        let mut store = store();
        let old = Key::Item(Pair {
            provider: "P".into(),
            external: " Card-1 ".into(),
        });
        let mut claim = bound(&old, "cat_1", "op_0", 1, None).stored();
        claim.payload["version"] = 1.into();
        store
            .streams
            .insert(old.retained_stream().unwrap(), vec![claim]);
        // A record of the card still writes its key the older way.
        let record = Entry {
            kind: "catalog.source-observation.recorded".into(),
            payload: json!({
                "observationId": "obs_1", "providerKey": "P", "externalKey": "obs_1",
                "languageCode": "en", "sourceRecordHash": "h", "observedAt": "t",
                "sourceProfileKey": "k", "sourceProfileVersion": "1",
                "sourceMappingFingerprint": "m", "sourcePayload": {},
                "normalized": {
                    "kind": "card", "languageCode": "en",
                    "externalCatalogItemReferences": [
                        { "providerKey": "P", "externalKey": " Card-1 " },
                    ],
                },
            }),
            corrects: None,
            at: None,
        };
        let stream = "catalog.source-observation-obs_1".to_owned();
        store.streams.insert(stream.clone(), vec![record]);
        store.naming.push((card(), stream));
        let taken = ask(&mut store, "cat_1", &[card()]);
        let stream = card().stream().unwrap();
        let taken = taken.unwrap();
        assert_eq!(
            told(&taken.writes[1]),
            (&*stream, 0, vec![(BOUND, 1), (RELEASED, 2)])
        );
    }

    #[test]
    fn nothing_is_taken_where_something_is_in_the_way() {
        let refused = |store: &mut Store, item: &str| ask(store, item, &[card()]).unwrap_err();
        assert_eq!(refused(&mut store(), "cat_2"), Kept::Unknown);
        let mut elsewhere = store();
        bind(&mut elsewhere, &card(), "cat_9", None);
        assert_eq!(refused(&mut elsewhere, "cat_1"), Kept::Elsewhere);
        let mut begun = store();
        let batch = vec![Written {
            kind: "x".into(),
            payload: json!({}),
        }];
        let execution = Execution::new(&"a".repeat(64), 2, vec![batch]);
        bind(&mut begun, &card(), "cat_1", Some(&execution));
        assert_eq!(refused(&mut begun, "cat_1"), Kept::Unfinished);
        let mut ended = store();
        let end = Entry {
            kind: "catalog.catalog-item.archived".into(),
            payload: json!({}),
            corrects: None,
            at: None,
        };
        let history = ended.streams.get_mut("catalog.item-cat_1").unwrap();
        history.push(end);
        assert!(matches!(refused(&mut ended, "cat_1"), Kept::Refused(_)));
    }

    #[test]
    fn a_key_nobody_has_is_no_change() {
        let other = Key::Item(pair("other"));
        assert_eq!(ask(&mut store(), "cat_1", &[other]), Ok(Taken::default()));
        assert_eq!(ask(&mut store(), "cat_1", &[]), Ok(Taken::default()));
    }
}

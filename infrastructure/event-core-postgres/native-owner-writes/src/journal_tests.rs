use super::*;
use serde_json::json;

fn consumer(store: &str) -> Consumer {
    Consumer {
        store_id: store.into(),
        incarnation: "one".into(),
    }
}

fn created() -> Record {
    Record::Created {
        source_incarnation: "source".into(),
        key_creation_epoch: 0,
    }
}

fn epoch(records: &[Record]) -> Result<Epoch, Unfit> {
    Epoch::replay([&[created()], records].concat())
}

fn registered(store: &str) -> Record {
    Record::Registered {
        consumer: consumer(store),
    }
}

fn blocked(reason: &str) -> Record {
    Record::Blocked {
        reason: reason.into(),
    }
}

#[test]
fn a_key_is_closed_once_every_store_says_so() {
    let mut key = epoch(&[registered("a"), registered("b")]).unwrap();
    assert_eq!((key.at, key.topology, key.is_closing), (0, 2, false));
    assert!(key.clone().apply(&key.applied()).is_err());
    key.apply(&key.closing()).unwrap();
    let receipt = key.receipt(&consumer("a"));
    key.apply(&receipt).unwrap();
    assert_eq!(key.pending().collect::<Vec<_>>(), [&consumer("b")]);
    for (record, why) in [
        (key.closing(), "invalid CLOSING transition"),
        (registered("c"), "registration is duplicate or CLOSING"),
        (receipt, "unknown, stale or duplicate receipt"),
        (
            key.applied(),
            "installation requires every CLOSED-THROUGH receipt",
        ),
    ] {
        assert_eq!(key.clone().apply(&record), Err(why));
    }
    key.apply(&blocked("b")).unwrap();
    key.apply(&key.receipt(&consumer("b"))).unwrap();
    key.apply(&key.applied()).unwrap();
    assert_eq!((key.at, key.topology, key.is_closing), (1, 2, false));
    assert_eq!((key.pending().count(), &key.blocked), (2, &None));
}

#[test]
fn a_history_that_cannot_be_is_refused() {
    let retired = Record::Retired {
        consumer: consumer("a"),
    };
    let closing = Record::Closing {
        epoch: 1,
        topology_revision: 0,
    };
    for (records, why) in [
        (vec![created()], "unknown or duplicate creation record"),
        (
            vec![registered("a"), registered("a")],
            "registration is duplicate or CLOSING",
        ),
        (vec![registered("")], "invalid key or incarnation"),
        (vec![retired], "retirement is unknown or CLOSING"),
        (vec![blocked("x")], "blocked outside CLOSING"),
        (vec![closing], "invalid CLOSING transition"),
    ] {
        assert_eq!(epoch(&records), Err(why));
    }
    assert_eq!(Epoch::replay([]), Err("partial or absent source history"));
    let at = |key_creation_epoch| {
        Epoch::replay([Record::Created {
            source_incarnation: "source".into(),
            key_creation_epoch,
        }])
    };
    let too_many = "invalid epoch or topology revision";
    assert_eq!(at(COUNTER_LIMIT), Err(too_many));
    let mut most = at(COUNTER_LIMIT - 1).unwrap();
    most.apply(&most.closing()).unwrap();
    assert_eq!(most.apply(&most.applied()), Err(too_many));
}

#[test]
fn a_store_closes_further_and_never_back() {
    let through = |epoch, topology_revision| Guard {
        source_incarnation: "source".into(),
        key_creation_epoch: 1,
        closed_through_epoch: epoch,
        topology_revision,
    };
    let last = through(3, 2);
    assert_eq!(through(4, 2).follows(Some(&last)), Ok(()));
    let other = Guard {
        source_incarnation: "other".into(),
        ..through(4, 2)
    };
    for guard in [
        through(3, 2),
        through(2, 2),
        through(4, 1),
        through(0, 2),
        other,
    ] {
        let why = Err("partial or non-monotonic consumer history");
        assert_eq!(guard.follows(Some(&last)), why, "{guard:?}");
    }
    let records = [Record::ClosedThrough {
        guard: last.clone(),
    }];
    assert_eq!(closed_through(&records), Ok(Some(&last)));
    let why = "corrupt consumer guard history";
    assert_eq!(closed_through(&[created()]), Err(why));
}

#[test]
fn a_record_is_written_as_the_typescript_writes_it() {
    let guard = epoch(&[]).unwrap().guard();
    let key = epoch(&[registered("a")]).unwrap();
    for (record, text) in [
        (
            created(),
            r#"{"kind":"CREATED","sourceIncarnation":"source","keyCreationEpoch":0}"#,
        ),
        (
            registered("\u{e9}\u{2028}\""),
            "{\"kind\":\"REGISTERED\",\"consumer\":{\"storeId\":\"\u{e9}\u{2028}\\\"\",\"incarnation\":\"one\"}}",
        ),
        (
            key.closing(),
            r#"{"kind":"CLOSING","epoch":0,"topologyRevision":1}"#,
        ),
        (
            key.receipt(&consumer("a")),
            r#"{"kind":"RECEIPT","epoch":0,"topologyRevision":1,"consumer":{"storeId":"a","incarnation":"one"}}"#,
        ),
        (blocked("why"), r#"{"kind":"BLOCKED","reason":"why"}"#),
        (
            key.applied(),
            r#"{"kind":"APPLIED","epoch":0,"topologyRevision":1}"#,
        ),
        (
            Record::ClosedThrough { guard },
            concat!(
                r#"{"kind":"CLOSED_THROUGH","guard":{"sourceIncarnation":"source","keyCreationEpoch":0,"#,
                r#""closedThroughEpoch":0,"topologyRevision":0}}"#
            ),
        ),
    ] {
        assert_eq!(serde_json::to_string(&record).unwrap(), text);
        assert_eq!(serde_json::from_str::<Record>(text).unwrap(), record);
    }
}

#[test]
fn a_journal_is_whole_or_not_read() {
    let zeros = "0".repeat(64);
    let records = ["a", "b"].map(|reason| json!({ "kind": "BLOCKED", "reason": reason }));
    let first = chained(&zeros, &records[0].to_string());
    let second = chained(&first, &records[1].to_string());
    let entries = |change: Change| {
        let mut entries = vec![
            ("1".to_owned(), records[0].clone(), first.clone()),
            ("2".to_owned(), records[1].clone(), second.clone()),
        ];
        change(&mut entries);
        entries
    };
    let head = |length: &str| Some((length.to_owned(), second.clone()));
    let read = decode(head("2"), entries(|_| ())).unwrap();
    assert_eq!((read.0.len(), &read.1), (2, &second));
    assert_eq!(decode(None, Vec::new()), Ok((Vec::new(), zeros)));
    let another = Some(("2".to_owned(), first.clone()));
    type Change = fn(&mut Vec<Entry>);
    let cases: [(_, Change, _); 8] = [
        (None, |_| (), "partial journal history"),
        (head("3"), |_| (), "partial journal history"),
        (head("0"), Vec::clear, "partial journal history"),
        (
            head("2"),
            |entries| entries[1].0 = "3".into(),
            "corrupt journal sequence",
        ),
        (
            head("2"),
            |entries| entries[1].1 = json!("x"),
            "corrupt journal sequence",
        ),
        (
            head("2"),
            |entries| entries[0].1["reason"] = json!("c"),
            "corrupt journal record",
        ),
        (
            head("2"),
            |entries| entries[1].2 = "x".into(),
            "corrupt journal record",
        ),
        (another, |_| (), "corrupt journal tail"),
    ];
    for (head, change, why) in cases {
        assert_eq!(decode(head, entries(change)), Err(why));
    }
}

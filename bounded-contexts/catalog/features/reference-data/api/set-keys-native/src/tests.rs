use super::*;
use chase_sets_projection_runner::event_store::APPEND_LOCK;
use serde_json::json;
use std::collections::BTreeMap;

const RULES: &str = include_str!("../../set-keys.ts");
const SCOPES: &str = include_str!("../../../../scope-registry/domain/contract.ts");
const CREATION: &str =
    include_str!("../../../../provider-scope-discovery/api/proposal-bulk-creation.ts");
const LEASES: &str =
    include_str!("../../../../../../../infrastructure/event-core-postgres/row-lease.ts");
const EVENT_STORE: &str =
    include_str!("../../../../../../../infrastructure/event-core-postgres/event-store.ts");
const GROUPS: &str = include_str!(
    "../../../../../../../infrastructure/bounded-context-runtime/projection-groups.ts"
);
const CHECKPOINTS: &str = include_str!(
    "../../../../../../../infrastructure/bounded-context-runtime/subscription-store.ts"
);
const TABLE: &str =
    include_str!("../../../../operator-session/read-model/set-name-request-schema.ts");

/// Runs what never waits.
fn done<T>(work: impl Future<Output = T>) -> T {
    let mut context = std::task::Context::from_waker(std::task::Waker::noop());
    match std::pin::pin!(work).poll(&mut context) {
        std::task::Poll::Ready(done) => done,
        std::task::Poll::Pending => panic!("a store of a test answers at once"),
    }
}

#[derive(Default)]
struct World {
    rows: Vec<Value>,
    asked: Vec<(&'static str, Vec<String>)>,
    records: BTreeMap<&'static str, Vec<(&'static str, Value)>>,
    read: Vec<String>,
}

impl Reads for World {
    type Error = ();

    async fn rows(&mut self, sql: &'static str, binds: &[&str]) -> Result<Vec<Value>, ()> {
        let binds = binds.iter().map(|bind| (*bind).to_owned()).collect();
        self.asked.push((sql, binds));
        Ok(self.rows.clone())
    }

    async fn batch(&mut self, sql: &'static str) -> Result<(), ()> {
        self.asked.push((sql, Vec::new()));
        Ok(())
    }

    async fn history(&mut self, record: &str) -> Result<Vec<(String, Value)>, ()> {
        self.read.push(record.to_owned());
        let history = self.records.get(record).into_iter().flatten();
        let named = history.map(|(change, payload)| {
            let kind = format!("catalog.reference-record.{change}");
            (kind, payload.clone())
        });
        Ok(named.collect())
    }
}

impl World {
    fn add(&mut self, id: &'static str, facts: Value) {
        let history = [("created", facts), ("published", json!({}))];
        self.records.entry(id).or_default().extend(history);
    }
}

fn record(of: &str, key: &str, parents: &[&str]) -> Value {
    let part = |id| json!({ "relationshipType": "part-of", "referenceId": id });
    json!({
        "typeKey": of, "key": key, "attributes": {},
        "relationships": parents.iter().map(part).collect::<Vec<_>>(),
    })
}

#[test]
fn a_key_has_the_address_search_makes_from_it() {
    for (key, address) in [
        ("ltr", "ltr"),
        (" LTR en ", "ltr-en"),
        ("Pok\u{e9}mon & Friends", "pokemon-and-friends"),
        ("--a__b--", "a-b"),
        ("\u{ff21}\u{2160}\u{212a}\u{130}", "aiki"),
        ("a\u{df}b", "a-b"),
        ("\u{62e1}\u{5f35}", ""),
        ("", ""),
    ] {
        assert_eq!(search_address(key), address, "{key}");
    }
}

#[test]
fn a_record_is_of_the_first_game_it_leads_to() {
    let mut world = World::default();
    world.add(
        "magic",
        record("product-line", " Magic-the-Gathering ", &[]),
    );
    world.add("lorcana", record("product-line", "disney-lorcana", &[]));
    world.add("odd", {
        let mut line = record("product-line", "other", &["lorcana"]);
        line["attributes"]["product-domain"] = "MTG".into();
        line
    });
    world.add("loop", record("series", "loop", &["loop", "set", "none"]));
    world.add("series", record("series", "series", &["loop", "magic"]));
    world.add("set", {
        let mut set = record("set", "set", &["gone", "series", "lorcana"]);
        set["attributes"]["product-domain"] = "pokemon".into();
        set
    });
    world.add("own", {
        let mut set = record("set", "own", &["loop"]);
        set["attributes"]["product-domain"] = "one-piece".into();
        set["relationships"]
            .as_array_mut()
            .unwrap()
            .push(json!({ "relationshipType": "like", "referenceId": "magic" }));
        set
    });
    let mut of = |id| done(domain(&mut world, id)).unwrap();
    assert_eq!(of("magic"), Some("magic"));
    // A line the contracts do not name says its game itself, and nothing it is part of does.
    assert_eq!(of("odd"), Some("magic"));
    assert_eq!(of("gone"), None);
    // By way of the series and the loop, which come back to the set and go on from there.
    assert_eq!(of("set"), Some("lorcana"));
    assert_eq!(of("loop"), Some("magic"));
    world.records.remove("set");
    world.records.remove("series");
    assert_eq!(done(domain(&mut world, "loop")).unwrap(), None);
    assert_eq!(done(domain(&mut world, "own")).unwrap(), Some("one-piece"));

    // The registry knows better than a record.
    world.rows = vec![json!("yugioh")];
    world.read.clear();
    assert_eq!(done(domain(&mut world, "magic")).unwrap(), Some("yugioh"));
    assert!(world.read.is_empty());
}

#[test]
fn a_revision_moves_a_record_to_another_game() {
    let mut world = World::default();
    world.add("magic", record("product-line", "magic-the-gathering", &[]));
    world.add("set", record("set", "set", &[]));
    assert_eq!(done(domain(&mut world, "set")).unwrap(), None);
    let revised = ("revised", record("set", "set", &["magic"]));
    world.records.get_mut("set").unwrap().push(revised);
    assert_eq!(done(domain(&mut world, "set")).unwrap(), Some("magic"));
}

#[test]
fn the_holders_of_an_address_are_named_with_their_games() {
    let mut world = World::default();
    world.add("line", record("product-line", "disney-lorcana", &[]));
    let mut row = |id: &str, domain: Value, parents: &[&str]| {
        let mut row = record("set", "LTR", parents);
        row["id"] = id.into();
        row["name"] = "Holder".into();
        row["domain"] = domain;
        world.rows.push(row);
    };
    row("one", "pokemon".into(), &["line"]);
    row("two", Value::Null, &["line"]);
    row("three", Value::Null, &[]);
    let found = done(holders(&mut world, "Ltr ", "own")).unwrap();
    let games: Vec<_> = found.iter().map(|of| (of.id.as_str(), of.domain)).collect();
    let expected = [
        ("one", Some("pokemon")),
        ("two", Some("lorcana")),
        ("three", None),
    ];
    assert_eq!(games, expected);
    // An append in progress is over before anything is looked at.
    let asked = [
        (FENCE, vec![]),
        (HOLDERS, vec!["ltr".to_owned(), "own".to_owned()]),
    ];
    assert_eq!(world.asked, asked);
    assert_eq!(
        held("ltr", &found[1]),
        "The key \"ltr\" is taken. \"Holder\" (Disney Lorcana set two) has the key \"LTR\", and each set or expansion needs its own page address. Choose another key."
    );
    assert!(held("ltr", &found[2]).contains("\"Holder\" (set three) has"));

    // A key without an address is shared by nobody.
    world.asked.clear();
    assert_eq!(done(holders(&mut world, "\u{62e1}", "own")), Ok(Vec::new()));
    assert!(world.asked.is_empty());
}

#[test]
fn a_holder_has_its_english_name_however_that_is_stored() {
    for (stored, name) in [
        (json!(" Base "), "Base"),
        (
            json!({ "defaultLocale": "en", "values": { "en": "Base", "ja": "x" } }),
            "Base",
        ),
        (
            json!({ "defaultLocale": "ja", "values": { "ja": "x" } }),
            "",
        ),
        (json!({ "defaultLocale": "en" }), ""),
        (Value::Null, ""),
    ] {
        assert_eq!(named(&stored), name, "{stored}");
    }
}

#[test]
fn a_command_claims_only_a_key_that_is_new_to_its_record() {
    let claim = |of, key, current| claimed(of, key, current);
    assert_eq!(claim(" Expansion", " LTR en ", None), Some("ltr en".into()));
    assert_eq!(claim("artist", "ltr", None), None);
    assert_eq!(claim("set", "\u{62e1}", None), None);
    assert_eq!(claim("set", "LTR-en", Some(("expansion", "ltr en"))), None);
    let other = Some(("set", "ltr"));
    assert_eq!(claim("set", "ltr-en", other), Some("ltr-en".into()));
    // One that was something else until now had no address.
    let artist = Some(("artist", "ltr"));
    assert_eq!(claim("set", "ltr", artist), Some("ltr".into()));
}

#[test]
fn the_lease_is_held_until_the_transaction_ends() {
    let mut world = World::default();
    assert_eq!(done(hold(&mut world, "me")), Ok(false));
    assert_eq!(world.asked, [(TAKE, vec!["me".to_owned()])]);
    world.asked.clear();
    world.rows = vec![json!(true)];
    assert_eq!(done(hold(&mut world, "me")), Ok(true));
    let asked = [TAKE, RELEASE].map(|sql| (sql, vec!["me".to_owned()]));
    assert_eq!(world.asked, asked);
}

#[test]
fn says_what_the_incumbent_says() {
    assert!(RULES.contains(&format!("\"{BUSY}\"")));
    for (domain, game) in GAMES {
        let quoted = format!("\"{domain}\": \"{game}\",");
        let plain = format!("  {domain}: \"{game}\",");
        assert!(
            RULES.contains(&quoted) || RULES.contains(&plain),
            "{domain}"
        );
    }
    assert!(RULES.contains("const SET_TYPE_KEYS: readonly string[] = [\"expansion\", \"set\"];"));
    assert!(RULES.contains(&format!("const RECORD_STREAM_PREFIX = \"{RECORDS}\";")));
    assert!(TABLE.contains("catalogSyncFanoutLeaseTable = \"catalog_sync_fanout_leases\""));
    for own in ["key: \"catalog-scope-creation\",", "ttlMs: 30_000,"] {
        assert!(CREATION.contains(own), "{own}");
    }
    let key = format!("EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY = \"{APPEND_LOCK}\";");
    assert!(EVENT_STORE.contains(&key));
    assert!(FENCE.contains(&format!("pg_advisory_xact_lock('{APPEND_LOCK}'::bigint)")));
}

/// What this crate does is what this text says. A change of it belongs here too.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            RULES,
            "export function isSetTypeKey(",
            "\nasync function readRecord(",
            0xc044_9092_eac8_7db3,
        ),
        (
            RULES,
            "\nconst RECORDS_PROJECTION",
            "\ntype HolderRow",
            0x8e97_3064_e236_1986,
        ),
        (
            GROUPS,
            "export function projectionGroupRowsIncompleteSql(",
            "\n}\n",
            0x6935_7d30_3057_bdb2,
        ),
        (
            CHECKPOINTS,
            "export function subscriptionCheckpointsRequireRecoverySql(",
            "\n}\n",
            0x4186_4ba2_c69c_141d,
        ),
        (
            RULES,
            "\nasync function readRecord(",
            "\n}\n",
            0xb5fc_86f3_36f7_2656,
        ),
        (
            RULES,
            "\nasync function productDomainOf(",
            "\n}\n",
            0x11b2_baae_7081_bd66,
        ),
        (
            SCOPES,
            "\nconst productDomainByProductLineReferenceRecordKey",
            ");\n",
            0xac80_8aa0_e64f_c719,
        ),
        (
            SCOPES,
            "export function catalogScopeProductDomainForProductLineKey(",
            "\n}\n",
            0xb005_3dfb_851e_8eb8,
        ),
        (
            SCOPES,
            "export function normalizeCatalogScopeProductDomain(",
            "\n}\n",
            0x064f_8926_18ee_ebb9,
        ),
        (
            CREATION,
            "export function withScopeCreationLease<",
            "\n}\n",
            0x03f8_7306_4575_1e4d,
        ),
        (
            LEASES,
            "\nasync function acquire(",
            "\n}\n",
            0xcb10_c39e_7571_e7db,
        ),
        (
            LEASES,
            "\nfunction release(",
            "\n}\n",
            0x54c3_c8c8_ecb9_dd65,
        ),
        (
            LEASES,
            "  const extend = async () => {",
            "\n  };\n",
            0x63c1_7dc5_9eea_0304,
        ),
        (
            EVENT_STORE,
            "export function gapSafeHeadSql(",
            "\n}\n",
            0x4a0f_1039_1bf0_7f65,
        ),
        (
            EVENT_STORE,
            "\nasync function readTransactionalHead(",
            "\n}\n",
            0x20ca_cede_54b2_d5d4,
        ),
    ];
    let changed = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let text = text.replace('\r', "");
            let start = text.find(from).unwrap();
            let end = start + text[start..].find(to).unwrap();
            let hash = text[start..end]
                .bytes()
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from}|{hash:#018x}"))
        });
    let changed: Vec<_> = changed.collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

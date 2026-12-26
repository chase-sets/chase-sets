use super::*;
use crate::check::{CHANGED, HISTORY_LIMIT, charged};
use crate::mirror::{
    CLEAR, INSTRUMENT, INSTRUMENT_MEMBERS, SNAPSHOT, clear, instrument, instruments,
};
use chase_sets_marketplace_offer_payment_authorization_runner::{
    HELD, PREVIEWED, REQUIRED, REVOKED, UNAVAILABLE,
};
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const BUYER: &str = "acc_1";

fn fact(kind: &str, version: i64, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "payments.checkout-affordances-acc_1".into(),
        version,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

/// `data` with members added or replaced.
fn with(mut data: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        data[key] = value.clone();
    }
    data
}

#[test]
fn the_replays_match_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    for (replay, kind) in [(MIRROR_REPLAY, "projection"), (CHECK_REPLAY, "reaction")] {
        assert!(replay.valid());
        let found: Vec<&Value> = contract["runners"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| s["projectionName"] == json!(replay.projection))
            .collect();
        assert_eq!(found.len(), 1);
        let s = found[0];
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!(kind));
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(
            s["checkpointBatchSize"],
            json!(replay.checkpoint_stride.get())
        );
        assert!(matches!(replay.cascades, Cascades::Disabled));
        for unset in [
            "projectionCascadeChunkSize",
            "projectionTransactionTimeoutMs",
            "projectionStatementTimeoutMs",
            "streamPrefixes",
        ] {
            assert_eq!(s[unset], json!("<undefined>"), "{unset}");
        }
        assert_eq!(s["inlineApply"], json!(false));
        assert_eq!(s["eventTypes"], json!(replay.event_types));
    }
}

/// Marketplace declares both groups replay-only. The mirror owns the copy.
#[test]
fn the_context_declares_the_groups_and_their_reset() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    for (replay, tables, list, key) in [
        (
            MIRROR_REPLAY,
            MIRROR_TABLES,
            "eventSubscriptions",
            "projectionName",
        ),
        (CHECK_REPLAY, CHECK_TABLES, "eventReactions", "reactionName"),
    ] {
        let named = |list: &str, key: &str| -> Vec<Value> {
            context[list]
                .as_array()
                .unwrap()
                .iter()
                .filter(|g| g[key] == json!(replay.projection))
                .cloned()
                .collect()
        };
        let groups = named("projectionGroups", "projectionName");
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
        assert_eq!(groups[0]["ownedTables"], json!(tables));
        assert_eq!(groups[0]["sourceContextNames"], json!([replay.source]));
        assert!(groups[0].get("projectionRevision").is_none());
        assert_eq!(replay.revision, 1);
        let declared = named(list, key);
        assert_eq!(declared.len(), 1);
        assert_eq!(declared[0]["sourceContextName"], json!(replay.source));
        assert_eq!(declared[0]["subscriptionVersion"], json!(replay.version));
        assert_eq!(declared[0]["eventTypes"], json!(replay.event_types));
        assert!(declared[0].get("streamPrefixes").is_none());
    }
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let projection = include_str!("../../instrument-projection.ts");
    let reconcile = include_str!("../../reconcile.ts");
    let runtime = include_str!("../../../../api/runtime.ts");
    let domain = include_str!("../../../../domain/domain.ts");
    let history = include_str!("../../../../../mutation-recovery/domain/history.ts");
    let request = include_str!("../../../../../mutation-recovery/domain/contracts.ts");
    let attempt = include_str!("../../../../../mutation-recovery/api/attempt.ts");
    let pins = [
        (
            projection,
            "export function buildInstrumentProjection(",
            "type MirroredInstrument =",
            0xc40f_53ee_b36f_7e9c,
        ),
        (
            projection,
            "export async function readBuyerInstruments(",
            "",
            0x9beb_c551_8dde_6412,
        ),
        (
            reconcile,
            "function buyerContext(",
            "",
            0xac60_f2f2_9cc3_f1b8,
        ),
        (
            runtime,
            "function privateRecord(",
            "export function createOfferPaymentAuthorization(",
            0xf87a_cea2_00ee_f39b,
        ),
        (
            runtime,
            "  async function load(",
            "  async function validateSource(",
            0xd4f1_7d3b_7772_bde5,
        ),
        (
            runtime,
            "  async function system(",
            "  async function read(",
            0xab8e_c07c_6c18_52b2,
        ),
        (
            runtime,
            "    reconcile: (context: EventStoreContext) =>",
            "",
            0x113e_aee8_c1e0_18dd,
        ),
        (
            domain,
            "export function decideAuthorization(",
            "",
            0x123e_1270_264a_a902,
        ),
        (
            history,
            "export const MAX_MARKETPLACE_RECOVERY_HISTORY_EVENTS",
            "",
            0x4cc7_0ef2_146c_4196,
        ),
        (
            request,
            "export function canonicalMarketplaceRequest(",
            "export function marketplaceCanonicalRequest(",
            0xf7b0_ada9_63b5_5f20,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let start = text.find(from).unwrap();
            let end = match *to {
                "" => text.len(),
                to => start + text[start..].find(to).unwrap(),
            };
            let hash = text[start..end]
                .bytes()
                .filter(|b| *b != b'\r')
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from} {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
    let projection = projection.replace('\r', "");
    for sql in [SNAPSHOT, CLEAR, INSTRUMENT] {
        assert!(projection.contains(sql), "{sql}");
    }
    assert!(attempt.contains(
        "createHash(\"sha256\").update(canonicalMarketplaceRequest(value)).digest(\"hex\")"
    ));
}

#[test]
fn a_fact_names_its_buyer_or_quarantines() {
    for (data, expected) in [
        (json!({ "accountId": "acc_1" }), Ok("acc_1")),
        (
            json!({ "accountId": "acc_1", "buyerAccountId": null }),
            Ok("acc_1"),
        ),
        (
            json!({ "accountId": "acc_1", "buyerAccountId": "acc_2" }),
            Ok("acc_2"),
        ),
        // `??` passes over nullish values alone.
        (
            json!({ "accountId": "acc_1", "buyerAccountId": "" }),
            Err(Stop::Poison),
        ),
        (
            json!({ "accountId": "acc_1", "buyerAccountId": 7 }),
            Err(Stop::Poison),
        ),
        (json!({ "accountId": 7 }), Err(Stop::Poison)),
        (json!({}), Err(Stop::Poison)),
        (json!([]), Err(Stop::Data)),
    ] {
        assert_eq!(buyer(&fact(MIRRORED, 1, data.clone())), expected, "{data}");
    }
}

fn card() -> Value {
    json!({
        "instrumentId": "card_one",
        "paymentMethodCategory": "card",
        "readiness": "ready",
        "displayLabel": "Visa 4242",
        "checkoutEligible": true,
        "removedAt": null,
        "isDefault": false,
    })
}

fn published(extra: Value) -> Fact {
    let data = json!({
        "accountId": BUYER,
        "publishedAt": AT,
        "savedCheckoutInstruments": [card()],
    });
    fact(PUBLISHED, 12, with(data, extra))
}

fn texts(values: &[Option<String>]) -> Vec<Option<&str>> {
    values.iter().map(Option::as_deref).collect()
}

#[test]
fn a_publication_replaces_the_buyers_copy() {
    let row = published(json!({}));
    let first = mirror::snapshot(&row).unwrap().unwrap();
    assert_eq!(first.sql, SNAPSHOT);
    assert_eq!(texts(&first.values), [Some(BUYER), Some(AT), Some("12")]);
    let cleared = clear(&row).unwrap();
    assert_eq!(
        (cleared.sql, texts(&cleared.values)),
        (CLEAR, vec![Some(BUYER)])
    );
    let items = instruments(&row).unwrap();
    assert_eq!(items, [card()]);
    let insert = instrument(&row, &items[0]).unwrap();
    assert_eq!(insert.sql, INSTRUMENT);
    assert_eq!(
        texts(&insert.values),
        [
            Some(BUYER),
            Some("card_one"),
            Some("card"),
            Some("ready"),
            Some("true"),
            Some("Visa 4242"),
            None
        ]
    );
    // The placeholders and the columns name one member each.
    assert_eq!(insert.values.len(), INSTRUMENT_MEMBERS.len() + 1);
    assert!(INSTRUMENT.contains("$7") && !INSTRUMENT.contains("$8"));
    assert_eq!(
        mirror::snapshot(&fact("payments.other", 1, json!([]))),
        Ok(None)
    );
}

/// What the incumbent's loop visits, and the values it cannot.
#[test]
fn the_list_is_iterated_as_javascript_does() {
    let list = |value: Value| instruments(&published(json!({ "savedCheckoutInstruments": value })));
    assert_eq!(list(json!([])), Ok(vec![]));
    assert_eq!(list(json!("")), Ok(vec![]));
    assert_eq!(
        list(json!("a\u{1f600}")),
        Ok(vec![json!("a"), json!("\u{1f600}")])
    );
    for value in [
        json!(null),
        json!(3),
        json!(true),
        json!({}),
        json!([card(), null]),
    ] {
        assert_eq!(list(value.clone()), Err(Stop::Poison), "{value}");
    }
    let missing = fact(PUBLISHED, 1, json!({ "accountId": BUYER }));
    assert_eq!(instruments(&missing), Err(Stop::Poison));
    // An element that is no object has none of the members.
    for item in [json!("a"), json!(3), json!([1])] {
        let bound = instrument(&published(json!({})), &item).unwrap().values;
        assert_eq!(bound[0].as_deref(), Some(BUYER));
        assert!(bound[1..].iter().all(Option::is_none), "{item}");
    }
}

#[test]
fn a_scalar_binds_as_its_javascript_text_and_a_structure_stalls() {
    let row = published(json!({ "publishedAt": 1.0 }));
    let first = mirror::snapshot(&row).unwrap().unwrap();
    assert_eq!(first.values[1].as_deref(), Some("1"));
    let item = with(
        card(),
        json!({ "checkoutEligible": 0, "displayLabel": 1e21 }),
    );
    let bound = instrument(&row, &item).unwrap().values;
    assert_eq!(bound[4].as_deref(), Some("0"));
    assert_eq!(bound[5].as_deref(), Some("1e+21"));
    for value in [json!([]), json!({})] {
        let odd = published(json!({ "accountId": value }));
        assert_eq!(mirror::snapshot(&odd), Err(Stop::Bind));
        assert_eq!(clear(&odd), Err(Stop::Bind));
        let item = with(card(), json!({ "displayLabel": value }));
        assert_eq!(instrument(&row, &item), Err(Stop::Bind));
    }
    assert_eq!(
        mirror::snapshot(&fact(PUBLISHED, 1, json!([]))),
        Err(Stop::Data)
    );
}

const HASH: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn source(instrument: &str, category: &str) -> Value {
    json!({ "useBalance": false, "instrumentId": instrument, "category": category })
}

fn snapshot(state: &str) -> Value {
    json!({
        "state": state,
        "generation": 1,
        "source": source("card_one", "card"),
        "consentVersion": "offer-automatic-charge-v1",
        "latestHeldOrderId": null,
    })
}

/// A buyer's authorization stream.
#[derive(Default)]
struct Stream(Vec<Fact>);

impl Stream {
    fn push(&mut self, kind: &str, payload: Value) -> &mut Self {
        let version = i64::try_from(self.0.len()).unwrap() + 1;
        self.0.push(fact(kind, version, payload));
        self
    }
    /// A change and the standing fact that follows it.
    fn change(&mut self, kind: &str, snapshot: Value) -> &mut Self {
        self.changed_by(kind, snapshot, None)
    }
    fn changed_by(&mut self, kind: &str, snapshot: Value, operation: Option<&str>) -> &mut Self {
        let state = snapshot["state"].clone();
        let mut record = json!({ "buyerAccountId": BUYER, "snapshot": snapshot });
        if let Some(id) = operation {
            record["operation"] = json!({ "id": id, "requestHash": HASH });
        }
        self.push(kind, record);
        let version = self.0.len() + 1;
        self.push(
            CHANGED,
            json!({
                "buyerAccountId": BUYER,
                "state": state,
                "available": state == "active",
                "streamVersion": version,
            }),
        )
    }
    fn preview(&mut self, snapshot: Value, operation: &str) -> &mut Self {
        self.push(
            PREVIEWED,
            json!({
                "buyerAccountId": BUYER,
                "snapshot": snapshot,
                "operation": { "id": operation, "requestHash": HASH },
                "preview": {
                    "previewId": HASH,
                    "source": source("card_one", "card"),
                    "consentVersion": "offer-automatic-charge-v1",
                    "authorityVersion": 1,
                },
            }),
        )
    }
    fn charges(&self) -> Result<Option<(&str, &str)>, Stop> {
        Ok(charged(&self.0, BUYER)?.map(|c| (c.instrument, c.category)))
    }
}

#[test]
fn only_an_active_authorization_of_a_payment_method_is_checked() {
    let none = with(
        snapshot("none"),
        json!({ "generation": 0, "source": null, "consentVersion": null }),
    );
    let mut stream = Stream::default();
    assert_eq!(stream.charges(), Ok(None));
    stream.change(REQUIRED, none.clone());
    assert_eq!(stream.charges(), Ok(None));
    // A preview decides nothing, whatever it would charge.
    stream.preview(none, "op_1");
    assert_eq!(stream.charges(), Ok(None));
    stream.changed_by(AUTHORIZED, snapshot("active"), Some("op_2"));
    assert_eq!(stream.charges(), Ok(Some(("card_one", "card"))));
    stream.preview(snapshot("active"), "op_3");
    assert_eq!(stream.charges(), Ok(Some(("card_one", "card"))));
    for (kind, state) in [
        (HELD, "held"),
        (UNAVAILABLE, "payment-method-unavailable"),
        (REVOKED, "revoked"),
    ] {
        let mut ended = Stream(Vec::new());
        ended
            .change(AUTHORIZED, snapshot("active"))
            .change(kind, snapshot(state));
        assert_eq!(ended.charges(), Ok(None), "{state}");
        let bank = with(
            snapshot("active"),
            json!({ "source": source("bank_one", "bank-account"), "generation": 2 }),
        );
        ended.change(RESUMED, bank);
        assert_eq!(ended.charges(), Ok(Some(("bank_one", "bank-account"))));
    }
    // The balance alone needs no payment method.
    let balance = json!({ "useBalance": true, "instrumentId": null, "category": null });
    let mut stream = Stream::default();
    stream.change(
        AUTHORIZED,
        with(snapshot("active"), json!({ "source": balance })),
    );
    assert_eq!(stream.charges(), Ok(None));
}

#[test]
fn an_ended_authorization_keeps_all_but_its_state() {
    let mut stream = Stream::default();
    let active = with(snapshot("active"), json!({ "latestHeldOrderId": "ord_1" }));
    stream
        .preview(snapshot("active"), "op_1")
        .change(AUTHORIZED, active.clone());
    let found = charged(&stream.0, BUYER).unwrap().unwrap();
    let [(kind, record), (after, standing)] = found.end(BUYER, 3);
    assert_eq!((kind, after), (UNAVAILABLE, CHANGED));
    assert_eq!(
        record,
        json!({
            "buyerAccountId": BUYER,
            "snapshot": with(active, json!({ "state": "payment-method-unavailable" })),
        })
    );
    assert_eq!(
        standing,
        json!({
            "buyerAccountId": BUYER,
            "state": "payment-method-unavailable",
            "available": false,
            "streamVersion": 5,
        })
    );
    // The incumbent's own load accepts what was appended.
    stream.push(kind, record).push(after, standing);
    assert_eq!(stream.charges(), Ok(None));
}

#[test]
fn a_history_the_incumbent_cannot_trust_quarantines() {
    type Break = fn(&mut Stream);
    let breaks: [(&str, Break); 14] = [
        ("a change without its standing fact", |s| {
            s.0.pop();
        }),
        ("another fact between the two", |s| {
            s.0.pop();
            s.preview(snapshot("active"), "op_2");
        }),
        ("a standing fact of another state", |s| {
            s.0[1].payload["state"] = json!("held");
        }),
        ("a standing fact of another version", |s| {
            s.0[1].payload["streamVersion"] = json!(3);
        }),
        ("a standing fact with a member more", |s| {
            s.0[1].payload["extra"] = json!(null);
        }),
        ("a standing fact alone", |s| {
            let standing = s.0[1].payload.clone();
            s.push(CHANGED, standing);
        }),
        ("a type the aggregate does not know", |s| {
            s.0[0].kind = "marketplace.offer-payment-authorization.archived".into();
        }),
        ("a preview on another fact", |s| {
            let preview =
                Stream::default().preview(snapshot("active"), "op_2").0[0].payload["preview"]
                    .clone();
            s.0[0].payload["preview"] = preview;
        }),
        ("a previewed fact without its preview", |s| {
            s.push(
                PREVIEWED,
                json!({ "buyerAccountId": BUYER, "snapshot": snapshot("active") }),
            );
        }),
        ("an operation recorded twice", |s| {
            s.preview(snapshot("active"), "op_1");
        }),
        ("another buyer's record", |s| {
            s.0[0].payload["buyerAccountId"] = json!("acc_2");
            s.0[1].payload["buyerAccountId"] = json!("acc_2");
        }),
        ("a record the schema refuses", |s| {
            s.0[0].payload["snapshot"]["generation"] = json!(-1);
        }),
        ("a record that is no object", |s| {
            s.0[0].payload = json!([]);
        }),
        ("a stream longer than the incumbent reads", |s| {
            while s.0.len() <= HISTORY_LIMIT {
                let id = format!("op_{}", s.0.len() + 100);
                s.preview(snapshot("active"), &id);
            }
        }),
    ];
    for (reason, change) in breaks {
        let mut stream = Stream::default();
        stream.changed_by(AUTHORIZED, snapshot("active"), Some("op_1"));
        assert_eq!(stream.charges(), Ok(Some(("card_one", "card"))));
        change(&mut stream);
        assert_eq!(stream.charges(), Err(Stop::Poison), "{reason}");
    }
    // One event fewer is a history it reads, and numbers compare by value.
    let mut stream = Stream::default();
    stream.changed_by(AUTHORIZED, snapshot("active"), Some("op_1"));
    stream.0[1].payload["streamVersion"] = json!(2.0);
    while stream.0.len() < HISTORY_LIMIT {
        let id = format!("op_{}", stream.0.len() + 100);
        stream.preview(snapshot("active"), &id);
    }
    assert_eq!(stream.charges(), Ok(Some(("card_one", "card"))));
}

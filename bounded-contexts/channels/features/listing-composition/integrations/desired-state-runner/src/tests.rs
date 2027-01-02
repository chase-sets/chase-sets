mod waiting;

use super::awaiting::{self, Shown};
use super::compose::*;
use super::link::{Link, Price, Report, State, Verdict};
use super::run::*;
use super::shape::{canonical, sha256};
use super::*;
use serde_json::json;

const CONTRACT: &str = include_str!("../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../context.json");
const REACTIONS: &str = include_str!("../../reactions.ts");
const RUNTIME: &str = include_str!("../../../api/runtime.ts");
const GATE: &str = include_str!("../../facts-gate.ts");
const CHECKPOINTS: &str = include_str!("../../../read-model/facts-checkpoints.ts");
const SHOWN_OFFER: &str = include_str!("../../../read-model/shown-offer.ts");
const DEPENDENCY: &str = include_str!(
    "../../../../../../../infrastructure/bounded-context-runtime/projection-dependency.ts"
);
const WANTED: &str = include_str!("../../../../reconciliation/read-model/source.ts");

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "marketplace.listing-lst_1".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: "2026-12-01T00:00:01.000Z".into(),
        occurred_at: "2026-12-01T00:00:00.000Z".into(),
        trace_id: None,
    }
}

fn copy(fact: &Fact) -> Fact {
    Fact {
        id: fact.id.clone(),
        stream: fact.stream.clone(),
        version: fact.version,
        position: fact.position,
        kind: fact.kind.clone(),
        payload: fact.payload.clone(),
        recorded_at: fact.recorded_at.clone(),
        occurred_at: fact.occurred_at.clone(),
        trace_id: fact.trace_id.clone(),
    }
}

fn with(mut value: Value, path: &str, to: Value) -> Value {
    *value.pointer_mut(path).expect(path) = to;
    value
}

/// The replays are the incumbent subscriptions as Channels' worker graph
/// declares them, so a change there fails here.
#[test]
fn replays_the_four_incumbent_subscriptions_in_manifest_order() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    for (replay, events, order) in [
        (MARKETPLACE, &MARKETPLACE_EVENT_TYPES[..], MARKETPLACE_ORDER),
        (CATALOG, &CATALOG_EVENT_TYPES[..], CATALOG_ORDER),
        (INVENTORY, &INVENTORY_EVENT_TYPES[..], INVENTORY_ORDER),
        (CHANNELS, &CHANNELS_EVENT_TYPES[..], CHANNELS_ORDER),
    ] {
        let found: Vec<&Value> = contract["runners"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|r| {
                r["projectionName"] == json!(replay.projection)
                    && r["sourceContextName"] == json!(replay.source)
            })
            .collect();
        let [s] = found.as_slice() else {
            panic!("one {} runner", replay.source);
        };
        assert!(replay.valid());
        assert_eq!(
            replay.lease,
            format!("projection-group:channels.{PROJECTION}")
        );
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{}:v{}", replay.source, replay.version)
        );
        for (name, value) in [
            ("subscriptionName", json!(replay.subscription)),
            ("handlerKind", json!("reaction")),
            ("targetContextName", json!(replay.target)),
            ("subscriptionVersion", json!(replay.version)),
            ("checkpointKey", json!(replay.checkpoint)),
            ("errorPolicy", json!("strict-per-stream")),
            ("checkpointBatchSize", json!(replay.checkpoint_stride.get())),
            ("order", json!(order)),
            ("inlineApply", json!(false)),
            ("eventTypes", json!(events)),
            ("projectionCascadeChunkSize", json!("<undefined>")),
            ("projectionTransactionTimeoutMs", json!("<undefined>")),
            ("projectionStatementTimeoutMs", json!("<undefined>")),
            ("streamPrefixes", json!("<undefined>")),
        ] {
            assert_eq!(s[name], value, "{name}");
        }
        assert!(matches!(replay.cascades, Cascades::Disabled));
        assert_eq!(replay.event_types, events);
        for kind in events {
            assert!(s["handlers"].get(kind).is_some(), "{kind}");
        }
        assert_eq!(s["handlers"].as_object().unwrap().len(), events.len());
    }
    const {
        assert!(MARKETPLACE_ORDER < CATALOG_ORDER);
        assert!(CATALOG_ORDER < INVENTORY_ORDER);
        assert!(INVENTORY_ORDER < CHANNELS_ORDER);
    };
}

#[test]
fn the_context_declares_a_group_that_replays_and_owns_nothing() {
    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let groups: Vec<&Value> = manifest["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    let sources = [MARKETPLACE, CATALOG, INVENTORY, CHANNELS].map(|r| r.source);
    assert_eq!(
        groups,
        [&json!({
            "projectionName": PROJECTION,
            "handlerKind": "reaction",
            "sourceContextNames": sources,
            "ownedTables": OWNED_TABLES,
            "sideEffectOnly": true,
            "independentSources": true,
            "requiredDuringBootstrap": false,
            "resetStrategy": "replay-only",
        })]
    );
}

/// What `afterPublicationFacts` wraps: the types the source's facts group is
/// subscribed to, without what this group appends itself.
#[test]
fn a_change_waits_for_the_group_that_writes_it_down() {
    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let mut waits = 0;
    for (replay, facts) in [
        (MARKETPLACE, MARKETPLACE_FACTS_KEY),
        (CATALOG, CATALOG_FACTS_KEY),
        (INVENTORY, INVENTORY_FACTS_KEY),
        (CHANNELS, CHANNELS_FACTS_KEY),
    ] {
        let source = replay.source;
        let projection = facts.split_once(':').unwrap().0;
        assert!(CHECKPOINTS.contains(&format!("  {source}: \"{projection}\",\n")));
        let found: Vec<&Value> = manifest["eventSubscriptions"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| {
                s["projectionName"] == json!(projection) && s["sourceContextName"] == json!(source)
            })
            .collect();
        let [subscription] = found.as_slice() else {
            panic!("one {source} facts subscription");
        };
        let version = &subscription["subscriptionVersion"];
        assert_eq!(facts, format!("{projection}:{source}:v{version}"));
        let written = subscription["eventTypes"].as_array().unwrap();
        for kind in replay.event_types {
            let own = kind.starts_with("channels.channel-listing.")
                || kind.starts_with("channels.channel-listing-reconciliation.");
            let expected = (written.contains(&json!(kind)) && !own).then_some(facts);
            assert_eq!(written_by(kind), expected, "{kind}");
            waits += usize::from(expected.is_some());
        }
    }
    assert_eq!(waits, 33);
    assert!(CHECKPOINTS.contains(&format!("const REACTION = \"{PROJECTION}\";\n")));
    let prefix = format!("LISTING_STREAM_PREFIX = \"{LISTING_STREAM}\";\n");
    assert!(CHECKPOINTS.contains(&prefix));
}

#[test]
fn a_fact_asks_for_what_its_handler_does() {
    let ids = json!({
        "listingId": "lst_named", "accountId": "acc_1", "inventoryItemId": "itm_1",
        "itemId": "itm_2", "holdId": "hld_1", "connectionId": "con_1", "runId": "clr_1",
    });
    let seen = |kind: &str| work(&fact(kind, ids.clone()));
    for kind in &MARKETPLACE_EVENT_TYPES[..8] {
        let named = if *kind == "marketplace.listing.created" {
            "lst_named"
        } else {
            "lst_1"
        };
        assert_eq!(seen(kind), Ok(Work::Listing(named.into())), "{kind}");
    }
    for kind in &MARKETPLACE_EVENT_TYPES[8..] {
        assert_eq!(seen(kind), Ok(Work::Account("acc_1".into())), "{kind}");
    }
    for kind in CATALOG_EVENT_TYPES {
        let mut row = fact(kind, ids.clone());
        // Another stream has no Catalog Item, which the incumbent refuses.
        assert_eq!(work(&row), Err(Stop::Poison), "{kind}");
        row.stream = "catalog.item-cat_1".into();
        assert_eq!(work(&row), Ok(Work::CatalogItem("cat_1".into())), "{kind}");
    }
    for kind in INVENTORY_EVENT_TYPES {
        let expected = match kind {
            "inventory.channel-stock-allocation.set" => Work::Allocation("itm_1".into()),
            "inventory.item.created" | "inventory.item.adjusted" | "inventory.hold.placed" => {
                Work::InventoryItem("itm_2".into())
            }
            _ => Work::Hold("hld_1".into()),
        };
        assert_eq!(seen(kind), Ok(expected), "{kind}");
    }
    for kind in CHANNELS_EVENT_TYPES {
        let expected = match kind {
            "channels.channel-listing.desired-state-changed" => Work::Operation,
            ENQUEUED | DRAINED => Work::Run("clr_1".into()),
            SETTLED => Work::Nothing,
            _ => Work::Connection("con_1".into()),
        };
        assert_eq!(seen(kind), Ok(expected), "{kind}");
    }
    let created = |id: Value| {
        work(&fact(
            "marketplace.listing.created",
            json!({ "listingId": id }),
        ))
    };
    assert_eq!(created(json!(7)), Ok(Work::Listing("lst_1".into())));
    assert_eq!(created(json!("")), Ok(Work::Listing(String::new())));
    let account = |payload| {
        work(&fact(
            "marketplace.seller-listing-availability.enabled",
            payload,
        ))
    };
    for (payload, id) in [
        (json!({}), "undefined"),
        (json!({ "accountId": null }), "null"),
        (json!({ "accountId": 1.0 }), "1"),
        (json!({ "accountId": true }), "true"),
    ] {
        assert_eq!(account(payload), Ok(Work::Account(id.into())));
    }
    assert_eq!(account(json!({ "accountId": [] })), Err(Stop::Shape));
    assert_eq!(account(json!([])), Err(Stop::Data));
}

#[test]
fn an_allocation_binds_what_its_projection_does() {
    const SET: &str = "inventory.channel-stock-allocation.set";
    let set = json!({
        "inventoryItemId": "itm_1", "accountId": "acc_1", "mode": "partitioned",
        "partitions": [{ "units": 2.0, "channelConnectionId": "con_1" }],
    });
    let (texts, partitions) = allocation(&fact(SET, set)).unwrap();
    assert_eq!(
        texts,
        ["itm_1", "acc_1", "partitioned"].map(|t| Some(t.into()))
    );
    assert_eq!(
        partitions,
        Some(json!([{ "units": 2, "channelConnectionId": "con_1" }]))
    );
    let (texts, partitions) = allocation(&fact(SET, json!({ "mode": null }))).unwrap();
    assert_eq!((texts, partitions), ([None, None, None], None));
    let (_, partitions) = allocation(&fact(SET, json!({ "partitions": null }))).unwrap();
    assert_eq!(partitions, Some(Value::Null));
    let odd = fact(SET, json!({ "accountId": {} }));
    assert_eq!(allocation(&odd), Err(Stop::Shape));
}

const CONNECTION_ID: &str = "con_1";
const LISTING_ID: &str = "lst_1";
/// These ids and hashes were computed with the incumbent's rules in Node.
const CHANNEL_LISTING: &str = "cl_62c952b211c63d209f375fee30f3df450955c2594dc2a8682658e11263361d74";
const PUBLISH_HASH: &str = "2976911d5121dc9ea3309d60c626b19513c0290a8483bcdd039590e16e6762b3";
const UPDATE_HASH: &str = "7e99a36fefce9293a502e5e1f7986f356cea7be329dd61b31bd5a80ebe7bf5c7";
const DELIST_HASH: &str = "ec99f42d81627cb232505f5eddb6ec905ebdc6c65ccee0cde660920bd6219180";

/// A listing that can be published, and the seller's connection to its channel.
struct Case {
    connection: Connection,
    settings: Option<Settings>,
    listing: Option<Listing>,
    reference: Reference,
    current: bool,
    link: Link,
}

fn case(provider: &str) -> Case {
    Case {
        connection: Connection {
            id: CONNECTION_ID.into(),
            account: "acc_1".into(),
            provider: provider.into(),
            connected: true,
        },
        settings: Some(Settings {
            percent: Some(7),
            ..Settings::default()
        }),
        listing: Some(Listing {
            revision: 3,
            status: "active".into(),
            pause: None,
            available: true,
            catalog_item: "cat_1".into(),
            options: json!([{ "dimensionId": "condition", "optionId": "nm" }]),
            option_key: "condition:nm".into(),
            categories: vec!["cards".into()],
            texts: [Some("Card".into()), None, None],
            graded: None,
            price: Some(("20.00".into(), "USD".into())),
            named_for_channel: false,
            quantity: Quantity::Units(3),
        }),
        reference: Reference::Linked("k".into()),
        current: true,
        link: Link::default(),
    }
}

impl Case {
    fn composed(&self) -> Result<Composed, Stop> {
        compose(&Facts {
            connection: &self.connection,
            settings: self.settings.as_ref(),
            listing_id: LISTING_ID,
            listing: self.listing.as_ref(),
            reference: self.reference.clone(),
            current: self.current,
            link: &self.link,
        })
    }

    fn reasons(&self) -> Vec<&'static str> {
        match self.composed().unwrap() {
            Composed::Blocked(reasons) => reasons,
            other => panic!("{other:?}"),
        }
    }

    fn hash(&self) -> (&'static str, String) {
        match self.composed().unwrap() {
            Composed::Desired { intent, hash, .. } => (intent, hash),
            other => panic!("{other:?}"),
        }
    }

    /// What the link would record.
    fn decided(&self) -> Option<(&'static str, Value)> {
        let revision = self.listing.as_ref().map_or(0, |listing| listing.revision);
        let ids = [CONNECTION_ID, CHANNEL_LISTING, LISTING_ID];
        self.link.decide(ids, revision, self.composed().unwrap())
    }

    fn listed(&mut self) -> &mut Listing {
        self.listing.as_mut().unwrap()
    }

    fn set(&mut self) -> &mut Settings {
        self.settings.as_mut().unwrap()
    }
}

fn changed(provider: &str, change: impl Fn(&mut Case)) -> Case {
    let mut case = case(provider);
    change(&mut case);
    case
}

fn desired(sequence: i64) -> Value {
    let case = case("tcgplayer");
    let (_, data) = case.decided().unwrap();
    with(data, "/desiredStateSequence", json!(sequence))
}

fn recorded(sequence: i64, adoption: &str) -> Value {
    json!({
        "connectionId": CONNECTION_ID,
        "channelListingId": CHANNEL_LISTING,
        "operationId": "cop_1",
        "reportedDesiredStateSequence": sequence,
        "reportedListingRevision": 3,
        "reportedDesiredStateHash": PUBLISH_HASH,
        "outcome": { "kind": "succeeded", "externalListingId": "ext_1" },
        "adoption": adoption,
    })
}

fn existing(kind: &str) -> Fact {
    let payload = json!({
        "connectionId": CONNECTION_ID, "bindingId": "bnd_1",
        "channelListingId": CHANNEL_LISTING, "listingId": LISTING_ID,
        "inventoryItemId": "itm_1", "externalListingId": "ext_1",
        "externalOfferId": "off_1", "variation": "a".repeat(64),
    });
    fact(
        &format!("channels.channel-listing.existing-{kind}"),
        payload,
    )
}

/// A row the seller already had on TCGplayer, which has no separate offers.
fn row(kind: &str) -> Fact {
    let payload = json!({
        "connectionId": CONNECTION_ID, "channelListingId": CHANNEL_LISTING,
        "listingId": LISTING_ID, "inventoryItemId": "itm_1",
        "externalListingId": "r".repeat(512), "externalOfferId": null,
    });
    fact(
        &format!("channels.channel-listing.existing-{kind}"),
        payload,
    )
}

const RECORDED: &str = "channels.channel-listing.publication-recorded";

fn published() -> Vec<Fact> {
    vec![
        fact(link::DESIRED, desired(1)),
        fact(RECORDED, recorded(1, "identity-and-state-applied")),
    ]
}

#[test]
fn a_listing_is_published_then_updated_then_taken_off() {
    assert_eq!(channel_listing(CONNECTION_ID, LISTING_ID), CHANNEL_LISTING);
    // The length is counted in scalars.
    assert_eq!(
        channel_listing("\u{1f600}c", "l"),
        "cl_b2fc7ff9b9eeca580c21a2f6a8f605153ba35db9a3115c41afa113fbaa35a354"
    );
    let first = case("tcgplayer");
    assert_eq!(first.hash(), ("publish", PUBLISH_HASH.into()));
    let kept = "chase-sets:snapshot-preserved:tcgplayer";
    let draft = json!({
        "channelListingId": CHANNEL_LISTING,
        "listingRevision": 3,
        "title": kept, "description": kept, "categoryKey": kept, "conditionKey": kept,
        "price": { "amountMinor": 2140, "currency": "USD" },
        "quantity": 3,
        "attributes": [],
    });
    let event = json!({
        "connectionId": CONNECTION_ID,
        "channelListingId": CHANNEL_LISTING,
        "listingId": LISTING_ID,
        "listingRevision": 3,
        "desiredStateSequence": 1,
        "desiredStateHash": PUBLISH_HASH,
        "intent": "publish",
        "draft": draft,
    });
    assert_eq!(first.decided(), Some((link::DESIRED, event)));
    let live = |change: fn(&mut Case)| {
        changed("tcgplayer", |case| {
            case.link = Link::load(&published()).unwrap();
            change(case);
        })
    };
    // The same draft is on the channel already, whatever its intent says.
    let same = live(|_| {});
    assert_eq!(same.hash(), ("update", UPDATE_HASH.into()));
    assert_eq!(same.decided(), None);
    let moved = live(|case| case.listed().quantity = Quantity::Units(2));
    let (kind, data) = moved.decided().unwrap();
    assert_eq!((kind, &data["intent"]), (link::DESIRED, &json!("update")));
    assert_eq!(data["desiredStateSequence"], json!(3));
    let gone = live(|case| {
        case.listed().status = "withdrawn".into();
        case.listed().quantity = Quantity::Units(0);
    });
    assert_eq!(gone.hash(), ("delist", DELIST_HASH.into()));
    let (_, data) = gone.decided().unwrap();
    assert_eq!(
        data["delist"],
        json!({
            "channelListingId": CHANNEL_LISTING,
            "listingRevision": 3,
            "lastPublishedPrice": { "amountMinor": 2140, "currency": "USD" },
            "lastPublishedQuantity": 3,
            "delistReasons": ["listing-not-active", "sold-out"],
        })
    );
}

#[test]
fn the_configuration_is_refused_before_the_listing() {
    let refused = |provider: &str, change: fn(&mut Case)| changed(provider, change).reasons();
    assert_eq!(
        refused("tcgplayer", |case| {
            case.settings = None;
            case.listing = None;
            case.reference = Reference::Unlinked;
        }),
        [
            "publication-settings-missing",
            "listing-facts-unavailable",
            "provider-catalog-item-reference-unlinked",
        ]
    );
    assert_eq!(
        refused("tcgplayer", |case| {
            case.listed().quantity = Quantity::Unavailable;
            case.listed().status = "draft".into();
            case.reference = Reference::Ambiguous;
        }),
        [
            "inventory-facts-unavailable",
            "provider-catalog-item-reference-ambiguous"
        ]
    );
    assert_eq!(
        refused("shopify", |_| {}),
        ["provider-composition-profile-unregistered"]
    );
    // eBay asks for no name, and a stale scan refuses before anything else.
    let unnamed = changed("ebay", |case| case.reference = Reference::Unlinked);
    assert_eq!(unnamed.hash().0, "publish");
    assert_eq!(
        refused("ebay", |case| {
            case.current = false;
            case.settings = None;
        }),
        ["provider-scope-not-current"]
    );
}

#[test]
fn every_reason_a_listing_is_refused_for_is_named_in_order() {
    let refused = |change: fn(&mut Case)| changed("tcgplayer", change).reasons();
    assert_eq!(
        refused(|case| {
            case.connection.connected = false;
            case.set().excluded = vec![LISTING_ID.into()];
            case.set().categories = Some(vec!["sealed".into()]);
            let listing = case.listed();
            listing.status = "paused".into();
            listing.available = false;
            listing.quantity = Quantity::Units(0);
            listing.price = None;
        }),
        [
            "connection-not-active",
            "listing-not-active",
            "seller-unavailable",
            "sold-out",
            "listing-excluded",
            "category-not-allowed",
            "missing-price",
        ]
    );
    assert_eq!(
        refused(|case| {
            case.listed().quantity = Quantity::Withheld;
            case.listed().price = Some(("1.00".into(), "EUR".into()));
        }),
        ["low-stock-withheld", "invalid-currency"]
    );
    assert_eq!(
        refused(|case| case.listed().quantity = Quantity::Units(1_000_001)),
        ["quantity-out-of-range"]
    );
    // An empty list allows nothing, not even a listing with no category.
    assert_eq!(
        refused(|case| {
            case.set().categories = Some(Vec::new());
            case.listed().categories = Vec::new();
        }),
        ["category-not-allowed"]
    );
    // Channels' own pause leaves the listing on the channel.
    let clamped = changed("tcgplayer", |case| {
        case.listed().status = "paused".into();
        case.listed().pause = Some("channel-inbound-dark".into());
    });
    assert_eq!(clamped.hash().0, "publish");
    let contracts = include_str!("../../../domain/contracts.ts");
    let list = |name: &str| -> Vec<&str> {
        let after = contracts
            .split_once(&format!("export const {name} = ["))
            .unwrap()
            .1;
        after
            .split_once("] as const;")
            .unwrap()
            .0
            .split('"')
            .skip(1)
            .step_by(2)
            .collect()
    };
    let configuration = list("channelPublicationConfigurationBlockingReasons");
    assert_eq!(REASONS[..configuration.len()], configuration[..]);
    assert_eq!(
        LISTING_REASONS,
        list("channelPublicationListingBlockingReasons")
    );
}

#[test]
fn a_listing_the_seller_already_had_on_ebay_stops_once_it_is_sold_out() {
    let managed = |quantity: Quantity, price: Option<(&str, &str)>| {
        changed("ebay", |case| {
            case.link = Link::load(&[existing("managed")]).unwrap();
            let listing = case.listed();
            listing.quantity = quantity;
            listing.price = price.map(|(amount, currency)| (amount.into(), currency.into()));
        })
    };
    let offer = |case: &Case| match case.composed().unwrap() {
        Composed::Desired {
            intent: "delist",
            content,
            ..
        } => (
            content["lastPublishedPrice"]["amountMinor"].clone(),
            content["lastPublishedQuantity"].clone(),
        ),
        other => panic!("{other:?}"),
    };
    let sold = managed(Quantity::Units(0), Some(("20.00", "USD")));
    assert_eq!(offer(&sold), (json!(2140), json!(0)));
    let unpriced = managed(Quantity::Units(0), None);
    assert_eq!(offer(&unpriced), (json!(0), json!(0)));
    assert_eq!(
        managed(Quantity::Withheld, None).reasons(),
        ["low-stock-withheld", "missing-price"]
    );
    assert_eq!(
        managed(Quantity::Units(1), Some(("20.00", "USD"))).hash().0,
        "update"
    );
    // Once it has ended there is nothing to take off.
    let ended = changed("ebay", |case| {
        case.link = Link::load(&[existing("managed"), existing("ended")]).unwrap();
        case.listed().quantity = Quantity::Units(0);
    });
    assert_eq!(ended.reasons(), ["sold-out"]);
}

#[test]
fn a_row_the_seller_already_had_on_tcgplayer_stops_unless_they_left_it_out() {
    let sold = |change: &dyn Fn(&mut Case)| {
        changed("tcgplayer", |case| {
            case.link = Link::load(&[row("managed")]).unwrap();
            // The channel names its own item, so Catalog need not.
            case.reference = Reference::Unlinked;
            case.listed().quantity = Quantity::Units(0);
            change(case);
        })
    };
    let (kind, data) = sold(&|_| {}).decided().unwrap();
    assert_eq!((kind, &data["intent"]), (link::DESIRED, &json!("delist")));
    assert_eq!(
        data["delist"]["lastPublishedPrice"]["amountMinor"],
        json!(2140)
    );
    assert_eq!(data["delist"]["lastPublishedQuantity"], json!(0));
    assert_eq!(
        sold(&|case| case.listed().price = None).reasons(),
        ["sold-out", "missing-price"]
    );
    assert_eq!(
        sold(&|case| case.set().excluded = vec![LISTING_ID.into()]).reasons(),
        ["sold-out", "listing-excluded"]
    );
    assert_eq!(
        sold(&|case| case.set().categories = Some(Vec::new())).reasons(),
        ["sold-out", "category-not-allowed"]
    );
    assert_eq!(
        sold(&|case| case.listed().quantity = Quantity::Withheld).reasons(),
        ["low-stock-withheld"]
    );
    let stocked = sold(&|case| {
        case.reference = Reference::Ambiguous;
        case.listed().quantity = Quantity::Units(1);
    });
    assert_eq!(stocked.hash().0, "update");
    // Once it has ended Catalog has to name the item again.
    let ended = sold(&|case| case.link = Link::load(&[row("managed"), row("ended")]).unwrap());
    assert_eq!(
        ended.reasons(),
        ["provider-catalog-item-reference-unlinked"]
    );
}

#[test]
fn facts_outside_the_incumbents_bounds_are_refused() {
    type Change = fn(&mut Case);
    let refused: [Change; 25] = [
        |case| case.connection.account = "a".repeat(129),
        |case| case.connection.provider = "p".repeat(65),
        |case| case.reference = Reference::Linked(String::new()),
        |case| case.reference = Reference::Linked("k".repeat(513)),
        |case| case.set().texts[0] = "x".repeat(1_001),
        |case| case.set().texts[2] = "x".repeat(5_001),
        |case| case.set().categories = Some(vec!["a".into(), "a".into()]),
        |case| case.set().excluded = vec![String::new()],
        |case| case.set().units[0] = Some(0),
        |case| case.set().units[1] = Some(1_001),
        |case| case.set().percent = Some(101),
        |case| case.set().minimum = Some(0),
        |case| case.set().minimum = Some(100_000_001),
        |case| case.set().unmatched = Some("lp".into()),
        |case| case.listed().revision = -1,
        |case| case.listed().pause = Some("x".repeat(129)),
        |case| case.listed().catalog_item = String::new(),
        |case| case.listed().option_key = "condition:lp".into(),
        |case| {
            case.listed().options =
                json!([{ "dimensionId": "condition", "optionId": "nm", "x": 1 }])
        },
        |case| case.listed().categories = vec!["a".repeat(129)],
        |case| case.listed().texts[1] = Some("x".repeat(100_001)),
        |case| case.listed().graded = Some(json!({ "grade": "10" })),
        |case| case.listed().price = Some(("20.005".into(), "USD".into())),
        |case| case.listed().price = Some(("10000000000.00".into(), "USD".into())),
        |case| case.listed().price = Some(("20.00".into(), "usd".into())),
    ];
    for (at, change) in refused.into_iter().enumerate() {
        assert_eq!(
            changed("tcgplayer", change).composed(),
            Err(Stop::Poison),
            "{at}"
        );
    }
    // A refusal comes before a reason.
    let both = changed("ebay", |case| {
        case.current = false;
        case.set().percent = Some(0);
    });
    assert_eq!(both.composed(), Err(Stop::Poison));
    // Pairs are trimmed and ordered by scalar, and what is not a pair is dropped.
    let admitted: [Change; 4] = [
        |case| {
            case.listed().options = json!([
                null, 3, { "dimensionId": "x" },
                { "dimensionId": " z ", "optionId": "1" }, { "dimensionId": "a", "optionId": " 2" },
                { "dimensionId": " ", "optionId": "3" },
            ]);
            case.listed().option_key = "a:2|z:1".into();
        },
        |case| {
            case.listed().options = json!("none");
            case.listed().option_key = String::new();
        },
        |case| case.listed().price = Some((" 9999999999.9 ".into(), "USD".into())),
        |case| {
            case.listed().graded = Some(json!({
                "gradingCompany": "PSA", "grade": "10", "certificationNumber": null,
                "population": { "populationAtGrade": 1, "populationHigher": null },
                "conditionDescriptors": [], "extra": 1,
            }));
        },
    ];
    for (at, change) in admitted.into_iter().enumerate() {
        assert_eq!(changed("tcgplayer", change).hash().0, "publish", "{at}");
    }
}

#[test]
fn a_price_rises_to_the_nearest_cent() {
    for (amount, percent, cents) in [
        ("20.00", None, 2000),
        ("0.05", Some(10), 6),
        ("0.01", Some(49), 1),
        ("0.01", Some(50), 2),
        ("1.5", Some(33), 200),
        ("0", Some(100), 0),
    ] {
        let case = changed("tcgplayer", |case| {
            case.set().percent = percent;
            case.listed().price = Some((amount.into(), "USD".into()));
        });
        let (_, data) = case.decided().unwrap();
        assert_eq!(
            data["draft"]["price"]["amountMinor"],
            json!(cents),
            "{amount}"
        );
    }
}

#[test]
fn a_price_named_for_the_channel_is_published_as_it_is() {
    for (named, cents) in [(false, 2200), (true, 2000)] {
        let case = changed("tcgplayer", |case| {
            case.set().percent = Some(10);
            case.listed().named_for_channel = named;
        });
        let (_, data) = case.decided().unwrap();
        assert_eq!(data["draft"]["price"]["amountMinor"], json!(cents));
    }
}

#[test]
fn a_connection_offers_the_units_it_may() {
    let mine = json!([
        { "channelConnectionId": "con_2", "units": 9 },
        { "channelConnectionId": CONNECTION_ID, "units": 1.5 },
        { "channelConnectionId": CONNECTION_ID, "units": 2 },
        { "channelConnectionId": CONNECTION_ID, "units": 7 },
    ]);
    let stock = |total, held, units| Stock {
        connection: CONNECTION_ID,
        cap: 10,
        total,
        held,
        partitions: None,
        units,
        buffer: Buffer::default(),
    };
    let buffer = Buffer {
        threshold: 5,
        holdback: 3,
    };
    for (stock, quantity) in [
        (stock(4, 1, [None, None]), Quantity::Units(3)),
        (stock(4, 9, [None, None]), Quantity::Units(0)),
        (stock(99, 0, [None, None]), Quantity::Units(10)),
        (stock(9, 0, [Some(2), None]), Quantity::Units(2)),
        (stock(3, 0, [None, Some(3)]), Quantity::Withheld),
        (stock(4, 0, [None, Some(3)]), Quantity::Units(4)),
        // Nothing free is sold out, not withheld.
        (stock(3, 3, [None, Some(3)]), Quantity::Units(0)),
        (
            Stock {
                buffer,
                ..stock(4, 0, [None; 2])
            },
            Quantity::Units(1),
        ),
        (
            Stock {
                buffer,
                ..stock(2, 0, [None; 2])
            },
            Quantity::Units(0),
        ),
        (
            Stock {
                buffer,
                ..stock(5, 0, [None; 2])
            },
            Quantity::Units(5),
        ),
        // Its own units are neither withheld nor held back.
        (
            Stock {
                partitions: Some(&mine),
                buffer,
                ..stock(4, 0, [None, Some(9)])
            },
            Quantity::Units(2),
        ),
        (
            Stock {
                partitions: Some(&mine),
                ..stock(1, 0, [None; 2])
            },
            Quantity::Units(1),
        ),
        (
            Stock {
                partitions: Some(&Value::Null),
                ..stock(4, 0, [None; 2])
            },
            Quantity::Units(0),
        ),
    ] {
        assert_eq!(stock.quantity(), quantity);
    }
}

#[test]
fn a_link_says_again_only_what_changed() {
    let linked = |history: &[Fact], change: fn(&mut Case)| {
        changed("tcgplayer", |case| {
            case.link = Link::load(history).unwrap();
            change(case);
        })
        .decided()
        .map(|(kind, _)| kind)
    };
    let withdrawn: fn(&mut Case) = |case| case.listed().status = "withdrawn".into();
    let unset: fn(&mut Case) = |case| case.settings = None;
    let blocked = |reasons: Value| {
        let payload = json!({
            "connectionId": CONNECTION_ID, "channelListingId": CHANNEL_LISTING,
            "listingId": LISTING_ID, "listingRevision": 3, "reasons": reasons,
        });
        fact(link::BLOCKED, payload)
    };
    let said = [blocked(json!(["listing-not-active"]))];
    assert_eq!(linked(&said, withdrawn), None);
    assert_eq!(linked(&said, unset), Some(link::BLOCKED));
    assert_eq!(linked(&[], withdrawn), Some(link::BLOCKED));
    let pending = [fact(link::DESIRED, desired(1))];
    assert_eq!(linked(&pending, |_| {}), None);
    let failed = |outcome: Value| {
        let report = with(recorded(1, "none"), "/outcome", outcome);
        let mut history: Vec<Fact> = pending.iter().map(copy).collect();
        history.push(fact(RECORDED, report));
        history
    };
    let rejected = failed(json!({ "kind": "rejected", "code": "conflict" }));
    assert_eq!(linked(&rejected, |_| {}), None);
    let unknown = failed(json!({ "kind": "outcome-unknown" }));
    assert_eq!(
        linked(&unknown, |case| case.listed().revision = 4),
        Some(link::DESIRED)
    );
    // A listing off the channel stays as it is while only its own reasons hold.
    let mut off = published();
    let gone = changed("tcgplayer", |case| {
        case.link = Link::load(&published()).unwrap();
        withdrawn(case);
    });
    off.push(fact(link::DESIRED, gone.decided().unwrap().1));
    off.push(fact(RECORDED, recorded(3, "identity-and-state-applied")));
    let link = Link::load(&off).unwrap();
    assert_eq!((link.state, link.version), (State::Delisted, 4));
    assert_eq!(link.pushed.quantity, Some(0));
    assert_eq!(linked(&off, withdrawn), None);
    assert_eq!(linked(&off, unset), Some(link::BLOCKED));
    assert_eq!(linked(&off, |_| {}), Some(link::DESIRED));
}

#[test]
fn a_link_holds_what_its_channel_reported() {
    let load = |history: &[Fact]| Link::load(history);
    let link = load(&published()).unwrap();
    assert_eq!(link.state, State::Published);
    assert_eq!(link.external_listing.as_deref(), Some("ext_1"));
    let price = Price {
        amount: 2140,
        currency: "USD".into(),
    };
    assert_eq!(
        (link.pushed.price, link.pushed.quantity),
        (Some(price), Some(3))
    );
    // An adopted identity neither publishes nor replaces the one it has.
    let mut adopted = published();
    let other = with(
        recorded(1, "identity-adopted"),
        "/outcome/externalListingId",
        json!("ext_2"),
    );
    adopted.push(fact(RECORDED, other.clone()));
    let link = load(&adopted).unwrap();
    assert_eq!(link.external_listing.as_deref(), Some("ext_1"));
    let first = [fact(link::DESIRED, desired(1)), fact(RECORDED, other)];
    let link = load(&first).unwrap();
    assert_eq!((link.state, link.pushed.quantity), (State::Pending, None));
    assert_eq!(link.external_listing.as_deref(), Some("ext_2"));
    // An applied report must name a desired state the link has.
    let unknown = [
        fact(link::DESIRED, desired(1)),
        fact(RECORDED, recorded(2, "identity-and-state-applied")),
    ];
    assert_eq!(load(&unknown), Err(Stop::Poison));
    let ended = load(&[existing("ended")]).unwrap();
    assert_eq!((ended.ids, ended.state), (None, State::Blocked));
}

#[test]
fn a_link_manages_the_row_the_seller_already_had() {
    let ids = [CONNECTION_ID, CHANNEL_LISTING, LISTING_ID];
    let row = |external: &str| {
        json!({
            "connectionId": CONNECTION_ID, "channelListingId": CHANNEL_LISTING,
            "listingId": LISTING_ID, "inventoryItemId": "itm_1",
            "externalListingId": external, "externalOfferId": null,
        })
    };
    let (ended, managed) = (
        "channels.channel-listing.existing-ended",
        "channels.channel-listing.existing-managed",
    );
    let mut link = Link::default();
    let mut to = |wanted: Option<&str>| {
        let events = link.manage(ids, "itm_1", wanted).unwrap();
        assert_eq!(link.external_listing.as_deref(), wanted);
        (events, link.version)
    };
    assert_eq!(to(None), (vec![], 0));
    assert_eq!(to(Some("row_1")), (vec![(managed, row("row_1"))], 1));
    assert_eq!(to(Some("row_1")), (vec![], 1));
    // It gives up the one it has first.
    let moved = vec![(ended, row("row_1")), (managed, row("row_2"))];
    assert_eq!(to(Some("row_2")), (moved, 3));
    assert_eq!(to(None), (vec![(ended, row("row_2"))], 4));
    assert_eq!(link.state, State::Blocked);
    let long = "r".repeat(513);
    for (item, wanted) in [("", "row_1"), ("itm_1", ""), ("itm_1", long.as_str())] {
        let refused = Link::default().manage(ids, item, Some(wanted));
        assert_eq!(refused, Err(Stop::Poison));
    }
}

/// What an operation sent for the desired state `sequence` reports.
fn report(operation: &str, sequence: i64, outcome: Value) -> Report {
    Report {
        operation: operation.into(),
        channel_listing: CHANNEL_LISTING.into(),
        sequence,
        revision: 3,
        hash: PUBLISH_HASH.into(),
        outcome,
    }
}

#[test]
fn a_link_records_an_outcome_once_and_only_for_what_it_shows() {
    let shown = |external: &str| json!({ "kind": "succeeded", "externalListingId": external });
    let rejected = || json!({ "kind": "rejected", "code": "conflict" });
    let said = |link: &Link, report: &Report| link.outcome(CONNECTION_ID, report).unwrap();
    let pending = Link::load(&[fact(link::DESIRED, desired(1))]).unwrap();
    let first = report("cop_1", 1, shown("ext_1"));
    let records = Verdict::Records {
        event: recorded(1, "identity-and-state-applied"),
        recompose: true,
    };
    assert_eq!(said(&pending, &first), records);
    assert_eq!(said(&Link::default(), &first), Verdict::Refused);
    assert_eq!(pending.outcome("con_2", &first), Ok(Verdict::Refused));
    let changes: [fn(&mut Report); 4] = [
        |report| report.channel_listing = "cl_2".into(),
        |report| report.sequence = 2,
        |report| report.revision = 4,
        |report| report.hash = UPDATE_HASH.into(),
    ];
    for change in changes {
        let mut other = first.clone();
        change(&mut other);
        assert_eq!(said(&pending, &other), Verdict::Refused);
    }
    let unnamed = report("cop_1", 1, json!({ "kind": "succeeded" }));
    let refused = pending.outcome(CONNECTION_ID, &unnamed);
    assert_eq!(refused, Err(Stop::Poison));

    let mut history = published();
    history.push(fact(link::DESIRED, desired(3)));
    let link = Link::load(&history).unwrap();
    let adopted = |report: &Report| match said(&link, report) {
        Verdict::Records { event, recompose } => (event["adoption"].clone(), recompose),
        other => panic!("{other:?}"),
    };
    assert_eq!(said(&link, &first), Verdict::Unchanged);
    // The same operation says something new of the desired state it was for.
    assert_eq!(
        said(&link, &report("cop_1", 1, rejected())),
        Verdict::Unchanged
    );
    let rebound = report("cop_1", 3, shown("ext_1"));
    assert_eq!(said(&link, &rebound), Verdict::Refused);
    let elsewhere = report("cop_2", 3, shown("ext_2"));
    assert_eq!(said(&link, &elsewhere), Verdict::Refused);
    assert_eq!(
        adopted(&report("cop_2", 3, shown("ext_1"))),
        (json!("identity-and-state-applied"), true)
    );
    assert_eq!(
        adopted(&report("cop_2", 3, rejected())),
        (json!("none"), false)
    );
    assert_eq!(
        adopted(&report("cop_2", 1, shown("ext_1"))),
        (json!("identity-adopted"), true)
    );
    assert_eq!(
        said(&link, &report("cop_2", 1, rejected())),
        Verdict::Unchanged
    );

    // What was sent before the link gave a listing up does not bring it back.
    let given_up = [
        row("managed"),
        fact(link::DESIRED, desired(2)),
        row("ended"),
        fact(link::DESIRED, desired(4)),
    ];
    let link = Link::load(&given_up).unwrap();
    let before = report("cop_1", 2, shown(&"r".repeat(512)));
    assert_eq!(said(&link, &before), Verdict::Unchanged);
    let after = report("cop_2", 4, shown("ext_2"));
    assert!(matches!(said(&link, &after), Verdict::Records { .. }));
}

#[test]
fn only_events_the_codec_admits_are_folded() {
    let refused = |event: Fact| assert_eq!(Link::load(&[event]), Err(Stop::Poison));
    refused(fact("channels.channel-listing.renamed", desired(1)));
    refused(fact(link::DESIRED, json!([])));
    for (path, to) in [
        ("/intent", json!("remove")),
        ("/desiredStateHash", json!("A".repeat(64))),
        ("/desiredStateSequence", json!(-1)),
        ("/listingRevision", json!(1.5)),
        ("/connectionId", json!("")),
        ("/draft/price/amountMinor", json!("1")),
        ("/draft/title", json!(null)),
        ("/draft/attributes", json!([{ "key": "" , "value": "" }])),
    ] {
        refused(fact(link::DESIRED, with(desired(1), path, to)));
    }
    for path in ["", "/draft", "/draft/price"] {
        let mut value = desired(1);
        value.pointer_mut(path).unwrap()["extra"] = json!(1);
        refused(fact(link::DESIRED, value));
    }
    let report = |path: &str, to: Value| {
        let history = [
            fact(link::DESIRED, desired(1)),
            fact(RECORDED, with(recorded(1, "none"), path, to)),
        ];
        assert_eq!(Link::load(&history), Err(Stop::Poison), "{path}");
    };
    report("/adoption", json!("all"));
    report("/outcome", json!({ "kind": "rejected", "code": "other" }));
    report("/outcome", json!({ "kind": "succeeded" }));
    report(
        "/outcome",
        json!({ "kind": "succeeded", "externalListingId": "e", "externalOfferId": null }),
    );
    report(
        "/outcome",
        json!({ "kind": "outcome-unknown", "code": "conflict" }),
    );
    let altered = |event: Fact, key: &str, to: Value| {
        let mut event = event;
        event.payload[key] = to;
        event
    };
    for (key, to) in [
        ("variation", json!("v")),
        ("bindingId", json!("")),
        ("externalListingId", json!("e".repeat(129))),
        ("externalOfferId", json!(null)),
    ] {
        refused(altered(existing("managed"), key, to));
    }
    for (key, to) in [
        ("externalListingId", json!("r".repeat(513))),
        ("externalOfferId", json!("off_1")),
        ("inventoryItemId", json!("")),
        ("bindingId", json!("bnd_1")),
        ("variation", json!("a".repeat(64))),
    ] {
        refused(altered(row("managed"), key, to));
    }
    let mut unnamed = row("ended");
    let payload = unnamed.payload.as_object_mut().unwrap();
    payload.remove("externalOfferId");
    refused(unnamed);
}

#[test]
fn a_run_belongs_to_its_scope() {
    let scope = Scope::new(CONNECTION_ID, CATALOG_ITEM, "itm_\"\u{e9}\u{2028}").unwrap();
    const DIGEST: &str = "456c08b4d8bfcd570d4279009e2fab79c17151ef90b56ca731d4b49aff05ff8c";
    let stream = format!("channels.channel-listing-reconciliation-scope-{DIGEST}");
    assert_eq!(scope.stream(), stream);
    assert_eq!(stream_of(&format!("clr_{DIGEST}_12")), Ok(stream.clone()));
    for run in [
        String::new(),
        "undefined".into(),
        format!("clr_{DIGEST}_"),
        format!("clr_{DIGEST}_1a"),
        format!("clr_{DIGEST}_1\n"),
        format!("clr_{}_1", DIGEST.to_uppercase()),
        format!("clr_{DIGEST}_{}", "1".repeat(60)),
    ] {
        assert_eq!(stream_of(&run), Err(Stop::Poison), "{run}");
    }
    assert_eq!(Scope::new("", ACCOUNT, "a"), Err(Stop::Poison));
    assert_eq!(
        Scope::new("c", ACCOUNT, &"a".repeat(129)),
        Err(Stop::Poison)
    );
    let first = Run::default().enqueued(&scope, &stream);
    assert_eq!(
        first,
        json!({
            "runId": format!("clr_{DIGEST}_1"), "connectionId": CONNECTION_ID,
            "scope": "catalog-item", "scopeKey": scope.key,
        })
    );
}

#[test]
fn a_run_drains_in_pages_and_starts_over_when_it_is_asked_for_again() {
    let scope = Scope::new(CONNECTION_ID, CONNECTION, CONNECTION_ID).unwrap();
    let stream = scope.stream();
    let enqueued = fact(ENQUEUED, Run::default().enqueued(&scope, &stream));
    let name = enqueued.payload["runId"].as_str().unwrap().to_owned();
    let page: Vec<String> = (0..LIMIT).map(|at| format!("lst_{at:03}")).collect();
    let mut history = vec![copy(&enqueued)];
    let run = Run::load(&history).unwrap();
    assert_eq!(run.live(&name), Some(&scope));
    assert_eq!(run.live("clr_other"), None);
    let chunk = run.drained(&name, &page);
    assert_eq!(
        chunk,
        json!({
            "runId": name, "fromCursor": null, "toCursor": "lst_099",
            "processedCount": 100, "remaining": true,
        })
    );
    history.push(fact(DRAINED, chunk));
    let run = Run::load(&history).unwrap();
    assert_eq!(
        (run.cursor.as_deref(), run.processed),
        (Some("lst_099"), 100)
    );
    let complete =
        json!({ "runId": name, "outcome": { "kind": "complete", "processedCount": 103 } });
    assert_eq!(run.settled(&name, 3, 103), complete);
    assert_eq!(
        run.settled(&name, 3, 104),
        json!({ "runId": name, "outcome": { "kind": "failed", "code": "affected-count-mismatch" } })
    );
    // Asked for again while it runs, it keeps its id and drains from the start.
    assert_eq!(run.enqueued(&scope, &stream), enqueued.payload);
    history.push(copy(&enqueued));
    let run = Run::load(&history).unwrap();
    assert!(run.restart);
    let restarted = run.restarted(&name);
    assert_eq!(
        (&restarted["fromCursor"], &restarted["toCursor"]),
        (&json!("lst_099"), &json!(null))
    );
    history.push(fact(DRAINED, restarted));
    let run = Run::load(&history).unwrap();
    assert_eq!(
        (run.restart, run.cursor.as_deref(), run.processed),
        (false, None, 0)
    );
    // A settled run is over, and the next has the stream's next version.
    history.push(fact(SETTLED, complete));
    let run = Run::load(&history).unwrap();
    assert_eq!(run.live(&name), None);
    let next = run.enqueued(&scope, &stream);
    assert_eq!(
        next["runId"],
        json!(format!("{}_6", name.rsplit_once('_').unwrap().0))
    );
    for (kind, path, to) in [
        (ENQUEUED, "/scope", json!("seller")),
        (ENQUEUED, "/scopeKey", json!("")),
        (DRAINED, "/processedCount", json!(-1)),
        (DRAINED, "/remaining", json!("true")),
        (DRAINED, "/toCursor", json!("")),
        (SETTLED, "/outcome/kind", json!("done")),
        (SETTLED, "/outcome/processedCount", json!(null)),
    ] {
        let of = history.iter().find(|event| event.kind == kind).unwrap();
        let odd = fact(kind, with(of.payload.clone(), path, to));
        assert_eq!(Run::load(&[odd]), Err(Stop::Poison), "{path}");
    }
}

#[test]
fn a_desired_state_becomes_its_lanes_operation() {
    let mut row = fact(link::DESIRED, desired(1));
    row.stream = link::stream(CHANNEL_LISTING);
    let operation = outbound::operation(&row).unwrap();
    assert_eq!(operation.id, "cop_c0141d6c1ca792d9ae1bbf1467256bb4a3646853");
    assert_eq!(
        operation.digest,
        "150ebc071f375ef05011ecd3530df563b0091a3f6cdb8579fbe2d5b364386a27"
    );
    assert_eq!(
        operation.payload,
        json!({ "kind": "draft", "draft": row.payload["draft"] })
    );
    let refused = |payload: Value| {
        let odd = Fact {
            payload,
            ..copy(&row)
        };
        assert_eq!(outbound::operation(&odd), Err(Stop::Poison));
    };
    for (path, to) in [
        ("/listingRevision", json!(0)),
        ("/desiredStateSequence", json!(2)),
        ("/connectionId", json!("\u{1f600}".repeat(257))),
        ("/draft/channelListingId", json!("cl_other")),
        ("/draft/title", json!("")),
        ("/draft/title", json!("x".repeat(4_097))),
        ("/draft/categoryKey", json!("x".repeat(257))),
        ("/draft/quantity", json!(1_000_001)),
        ("/draft/price/currency", json!("usd")),
        (
            "/draft/attributes",
            json!([{ "key": "a", "value": "1" }, { "key": "a", "value": "2" }]),
        ),
    ] {
        refused(with(row.payload.clone(), path, to));
    }
    let off = changed("tcgplayer", |case| {
        case.link = Link::load(&published()).unwrap();
        case.listed().status = "withdrawn".into();
        case.listed().quantity = Quantity::Units(0);
    });
    let (_, payload) = off.decided().unwrap();
    let off = Fact {
        payload,
        version: 3,
        ..row
    };
    assert_eq!(
        outbound::operation(&off).unwrap().digest,
        "d56e49198311918beec57adb417017ed24f6742bff742df6cd5c979b556f0df8"
    );
}

#[test]
fn a_change_sent_once_more_is_an_operation_of_its_own() {
    let mut row = fact(link::DESIRED, desired(1));
    row.stream = link::stream(CHANNEL_LISTING);
    let operation = outbound::operation(&row).unwrap();
    let again = |repair| outbound::repair_id(&operation.desired, repair);
    assert_eq!(
        again("resume-7"),
        "cop_2f815250c7ed61304256d875c07fff5e875fca61"
    );
    assert_ne!(again("resume-7"), again("resume-8"));
    let chosen = outbound::repush_id(&operation.desired, "choice-7");
    assert_eq!(chosen, "cop_7ed9d9ccd9b2dff801194b42083ab23084bb8b01");
}

#[test]
fn the_buffer_is_the_policy_in_force() {
    let value =
        |threshold: i64| json!({ "bufferThresholdUnits": threshold, "bufferHoldbackUnits": 1 });
    let one = |value: Value, from: i64, until: Option<i64>| policy::Candidate {
        value,
        from_ms: Some(from),
        until_ms: Some(until),
    };
    let at = |candidates: &[policy::Candidate]| policy::resolve(candidates, 100);
    let buffer = |threshold| {
        Ok(Buffer {
            threshold,
            holdback: 1,
        })
    };
    assert_eq!(at(&[]), Ok(Buffer::default()));
    let newest_first = [
        one(value(1), 101, None),
        one(value(2), 90, Some(100)),
        one(value(3), 80, Some(101)),
    ];
    assert_eq!(at(&newest_first), buffer(3));
    // A value the policy refuses is the fallback, not the next document.
    for odd in [
        value(1_001),
        json!([]),
        json!({ "bufferThresholdUnits": 1 }),
        json!({ "bufferThresholdUnits": 1, "bufferHoldbackUnits": 0.5 }),
        json!({ "bufferThresholdUnits": 1, "bufferHoldbackUnits": 1, "x": 1 }),
    ] {
        assert_eq!(
            at(&[one(odd, 0, None), one(value(4), 0, None)]),
            Ok(Buffer::default())
        );
    }
    let unread = policy::Candidate {
        value: value(1),
        from_ms: None,
        until_ms: Some(None),
    };
    assert_eq!(at(&[unread]), Err(Stop::Shape));
    let allocation = include_str!("../../../domain/allocation.ts");
    assert!(allocation.contains(&format!("policyKey: \"{}\"", policy::POLICY_KEY)));
}

#[test]
fn json_is_written_as_the_incumbent_hashes_it() {
    assert_eq!(
        canonical(&json!({ "b": [1.0, "\u{1f600}"], "a": { "\u{ff}": null, "z": 1e21 } })),
        "{\"a\":{\"z\":1e+21,\"\u{ff}\":null},\"b\":[1,\"\u{1f600}\"]}"
    );
}

/// Every statement is the incumbent's, but for the row the outbound store
/// returns and the reaction drops.
#[cfg(feature = "native-postgres")]
#[test]
fn the_statements_are_the_incumbents() {
    use super::postgres::*;
    let plain = |sql: &str| sql.split_whitespace().collect::<Vec<_>>().join(" ");
    let queries = include_str!("../../../read-model/queries.ts");
    let store = include_str!("../../../../outbound-sync/api/store.ts");
    for (source, statements) in [
        (
            REACTIONS,
            &[
                LISTING_CONNECTIONS,
                ACCOUNT_CONNECTIONS,
                CATALOG_ITEM_CONNECTIONS,
                INVENTORY_ITEM_CONNECTIONS,
                HOLD_ITEM,
            ][..],
        ),
        (
            include_str!("../../../read-model/facts-projection.ts"),
            &[ALLOCATION],
        ),
        (
            include_str!("../../../api/listing-publication-application.ts"),
            &[COLLISION],
        ),
        (
            queries,
            &[
                super::postgres::CONNECTION,
                SETTINGS,
                LISTING,
                QUANTITY,
                CATEGORIES,
                REFERENCE,
                AFFECTED,
                AFFECTED_COUNT,
            ],
        ),
        (RUNTIME, &[RESERVE, RESERVED]),
        (DEPENDENCY, &[STOPPED]),
        (
            include_str!("../../../../ebay-connection/read-model/listing-matches.ts"),
            &[SCOPE],
        ),
        (
            store,
            &[
                LANE, LANE_LOCK, OPERATIONS, SUPERSEDE, REPLACE, ENQUEUE, LATEST, REPAIR, CURRENT,
                REPUSH,
            ],
        ),
        (CHECKPOINTS, &[AWAITING]),
        (SHOWN_OFFER, &[SHOWN]),
        (GATE, &[LISTED, LISTING_ITEM, WRITTEN_DOWN]),
    ] {
        let source = plain(source);
        for sql in statements {
            assert!(source.contains(&plain(sql)), "{sql}");
        }
    }
    let compared = WANTED.split_once("const comparedLinkSql = `").unwrap().1;
    let through = GATE.split_once("const APPLIED_THROUGH = `").unwrap().1;
    let through = through.split_once("`;").unwrap().0;
    assert_eq!(plain(through), plain(APPLIED_THROUGH));
    let gate = plain(&GATE.replace("${APPLIED_THROUGH}", through));
    for sql in [PASSED, TRIMMED] {
        assert!(gate.contains(&plain(sql)), "{sql}");
    }
    let compared = compared.split_once("`;").unwrap().0;
    let wanted = plain(&WANTED.replace("${comparedLinkSql}", compared));
    assert!(wanted.contains(&plain(EXPECTED)));
    assert!(REACTIONS.contains("{ runId: String(event.data.runId), limit: 100 }"));
    const { assert!(LIMIT == 100) };
}

/// The decisions this crate translates. A changed one is read again before its
/// pin is moved.
#[test]
fn the_decisions_are_the_incumbents() {
    let between = |text: &'static str, from: &str, to: &str| {
        let rest = text.split_once(from).unwrap().1;
        rest.split_once(to).unwrap().0
    };
    let queries = include_str!("../../../read-model/queries.ts");
    let csv = include_str!("../../../../tcgplayer-csv/domain/profile.ts");
    let checks = include_str!("../../../../outbound-sync/domain/validation.ts");
    let drafts = include_str!("../../../../publication-port/domain/validation.ts");
    let store = include_str!("../../../../outbound-sync/api/store.ts");
    for (name, text, pin) in [
        (
            "reactions.ts",
            REACTIONS,
            "6aa3621e0c2d617ad353dcf4e0374552685c2b06fa36476f5704812758321119",
        ),
        (
            "facts-gate.ts",
            GATE,
            "114b2b27f386bbb38d80434a1f97f1e52d94eda8474c2a9f87e02172c000c47f",
        ),
        (
            "facts-checkpoints.ts",
            CHECKPOINTS,
            "0c367f7ebbec3ea05413f09232d252dcc50aef444380caaf2edf600a00c3c432",
        ),
        (
            "awaiting-creation.ts",
            include_str!("../../../domain/awaiting-creation.ts"),
            "1a89e6b8dec3dd6c2341aa4480384014786f96ff5588975d9d8cf363d2740378",
        ),
        (
            "shown-offer.ts",
            SHOWN_OFFER,
            "b15459534d0855f79e7ff1926a31237a7e77fc1d6aabca454d2ffcb33436387f",
        ),
        (
            "projection-dependency.ts",
            DEPENDENCY,
            "ddd25ac19a7b8780dd7b6193f8bc8e08eaac33519dcf0556dc7d4d106bf7fd61",
        ),
        (
            "listing-publication-application.ts",
            include_str!("../../../api/listing-publication-application.ts"),
            "3c8808383bdae6798f7a3d1680941ee9a200a51f114d50aef2d72742f3dd0796",
        ),
        (
            "enqueue",
            between(
                RUNTIME,
                "  async function enqueue(\n",
                "  async function applyConfigurationDecision(",
            ),
            "8bee08f0d858e1584c1f8daec86ba0b990cf0ae1ed72aa5fdd771a96966e3acb",
        ),
        (
            "drain",
            between(
                RUNTIME,
                "    drainChannelListingDesiredStateReconciliation: async (input, context) => {\n",
                "    resolveChannelPublishableQuantity: async (input) =>\n",
            ),
            "272276e7d25884e4934e579e9219b310911841fac21842f7fe7573f9092e0265",
        ),
        (
            "a write another change got ahead of",
            between(
                RUNTIME,
                "export function requireChannelListingWrite(",
                "function assertClosed(",
            ),
            "a2d87ec2b3f07643bc458567749b1d6decbaa8801c2311438374f2dc4e990366",
        ),
        (
            "an existing listing",
            between(
                RUNTIME,
                "    linkExistingChannelListing: async (input, context) => {\n",
                "    recordChannelListingPublicationOutcome: async (input, context) => {\n",
            ),
            "d8e7da2e13b201f139383b48ec8cfd2b9118f8a249a0a609420fdf8b071fc765",
        ),
        (
            "an outcome",
            between(
                RUNTIME,
                "    recordChannelListingPublicationOutcomeInTransaction: async (input, context, db) => {\n",
                "    enqueueChannelListingDesiredStateBackfill: (input, context) =>\n",
            ),
            "6fd260a1665727591a7972bf2e42a4fda0489125111f8d0800caac2b7933751a",
        ),
        (
            "an operation's reservation",
            RUNTIME
                .split_once("async function reservePublicationOperation(\n")
                .unwrap()
                .1,
            "f403d3c6df1d7807349fce5cee4dd1fcd5f14e60e355e6ac126fea9dee0c48a9",
        ),
        (
            "the facts",
            between(
                queries,
                "export type ListingStockRow = Readonly<{\n",
                "export async function readChannelListingProviderProductReferences(",
            ),
            "eb67969b485bc9ee3596c1fdbb409b5537f1189e5fc989a9f28cb47b3f12cb2a",
        ),
        (
            "compose.ts",
            include_str!("../../../domain/compose.ts"),
            "01b60bf84c8d85384205e31c5c1d5e2eaae94377b0629ba99e1ea3b8247af5ea",
        ),
        (
            "link.ts",
            include_str!("../../../domain/link.ts"),
            "858aa1d17438cc5d2ee47c415762cb8d0cf7a0667c0ad7a537c55a7b37a295ad",
        ),
        (
            "parse.ts",
            include_str!("../../../domain/parse.ts"),
            "6040695f753db728e5181d4dddd3e49363ff77db9a39237f9af3331c70587f80",
        ),
        (
            "codecs.ts",
            include_str!("../../../domain/codecs.ts"),
            "6348ac13adb1741ee5a2aac07208a4767c56b44f77669e89c0b41a3b114aab6a",
        ),
        (
            "reconciliation.ts",
            include_str!("../../../domain/reconciliation.ts"),
            "19161a3b7713f30c981023ee88c03e859f9cac7de157e16c82495525530577ab",
        ),
        (
            "allocation.ts",
            include_str!("../../../domain/allocation.ts"),
            "225f8d4797b5309d577907f5540b760337c2357e0eeea437e3b7833473577d00",
        ),
        (
            "price-increase.ts",
            include_str!("../../../domain/price-increase.ts"),
            "a2e07a455f1bc1eeb67dd9d3049f4f14721011941da3512f54119aa34c47c837",
        ),
        (
            "eBay's profile",
            between(
                include_str!("../../../../ebay-publication/domain/profile.ts"),
                "export const ebayCompositionProfiles",
                "/** An eBay outage",
            ),
            "768bdc793a43dd85f2546d5c9641576cdcf21709c469c496b235097eefbca362",
        ),
        (
            "TCGplayer's profile",
            csv.split_once("export const tcgplayerCompositionProfiles")
                .unwrap()
                .1,
            "dc9775e7502fd06ae3f0897b4dca776b0d1f71533fcf1c2728df575119a130d4",
        ),
        (
            "an operation",
            between(
                checks,
                "export function assertEnqueueOutboundOperation(\n",
                "export function assertClaimedOperationClaimant(",
            ),
            "bb3c7f153290dad5b0e68cd0b139de8fdb96f220e9cac4b589b9d6b1cfcfa4bb",
        ),
        (
            "a draft",
            between(
                drafts,
                "export function assertChannelPublicationDraft(\n",
                "export function assertPublishListingInput(",
            ),
            "f6fa698848d7a8e16e46583b7675d0fee355c26929722753eaf6a155466ca428",
        ),
        (
            "the change a channel should show",
            between(
                WANTED,
                "export async function readExpectedReconciliationListings(\n",
                "// eBay listings are compared one by one",
            ),
            "db9755cab5ecfd13c9644539e08596c346e660308a1192b809aa5199d25257c7",
        ),
        (
            "mapExpectedListing",
            WANTED.split_once("function mapExpectedListing(").unwrap().1,
            "0fd05a31923a6c73dbe14673f0bac5e7b055b534e9308ea82f660b600221747d",
        ),
        (
            "a repair",
            between(
                store,
                "    enqueueReconciliationRepair: async (\n",
                "    readOutboundOperationsByIds: async (\n",
            ),
            "b4102fd7b87646803b8d34b53caf977a162d338d24b05997ebbaf93bc2e20f72",
        ),
        (
            "assertRepairReplay",
            between(
                store,
                "function assertRepairReplay(\n",
                "function deriveOperationId(",
            ),
            "70ca0b40348d1f18eaa940596f216886e5363d1373bfa73b5caae2ca2f8ed829",
        ),
        (
            "payload-digest.ts",
            include_str!("../../../../outbound-sync/api/payload-digest.ts"),
            "3b0b9ea081d28108412fe8da84e784027ec3a97bbd4fa0c1f3f5431e698de3a0",
        ),
    ] {
        assert_eq!(sha256(text), pin, "{name}");
    }
}

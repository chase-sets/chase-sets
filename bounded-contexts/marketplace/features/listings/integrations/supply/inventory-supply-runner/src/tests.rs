use super::*;
use crate::listing::{Listing, SELLER, SOLD, Status};
use crate::policy::{Digits, Document, Facts, Policy, Snapshot};
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
/// `AT` in milliseconds.
const AT_MS: i64 = 1_796_083_200_000;

fn some(values: &[&str]) -> Vec<Option<String>> {
    values.iter().map(|v| Some((*v).to_owned())).collect()
}

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "any".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn with(mut data: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        data[key] = value.clone();
    }
    data
}

fn planned(kind: &str, data: Value) -> Plan {
    plan(kind, &data, 7, AT).unwrap().unwrap()
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:inventory:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:marketplace.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Marketplace's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let runners = contract["runners"].as_array().unwrap();
    let found: Vec<&Value> = runners
        .iter()
        .filter(|s| s["projectionName"] == PROJECTION)
        .collect();
    let [s] = found.as_slice() else {
        panic!("one subscription writes the group");
    };
    assert_eq!(s["subscriptionName"], REPLAY.subscription);
    assert_eq!(s["handlerKind"], "projection");
    assert_eq!(s["sourceContextName"], REPLAY.source);
    assert_eq!(s["targetContextName"], REPLAY.target);
    assert_eq!(s["subscriptionVersion"], REPLAY.version);
    assert_eq!(s["checkpointKey"], REPLAY.checkpoint);
    assert_eq!(s["errorPolicy"], "strict-per-stream");
    assert_eq!(s["checkpointBatchSize"], REPLAY.checkpoint_stride.get());
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], "<undefined>", "{unset}");
    }
    assert_eq!(s["inlineApply"], false);
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let mut handled: Vec<&String> = s["handlers"].as_object().unwrap().keys().collect();
    handled.sort();
    let mut types = EVENT_TYPES.to_vec();
    types.sort_unstable();
    assert_eq!(handled, types);
}

#[test]
fn the_group_declares_a_replay_only_reset() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let groups = context["projectionGroups"].as_array().unwrap();
    let found: Vec<&Value> = groups
        .iter()
        .filter(|g| g["projectionName"] == PROJECTION)
        .collect();
    let [group] = found.as_slice() else {
        panic!("one group");
    };
    assert_eq!(group["resetStrategy"], "replay-only");
    assert_eq!(group["sourceContextNames"], json!(["inventory"]));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    assert!(group.get("projectionRevision").is_none());
}

/// Whitespace aside, each statement is one the incumbent runs.
#[test]
fn each_statement_is_the_incumbents() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let incumbent = flat(include_str!("../../supply-projection.ts"));
    for sql in [
        LOCATION_CREATED,
        LOCATION_UPDATED,
        LOCATION_ARCHIVED,
        ITEM_CREATED,
        ITEM_ADJUSTED,
        HOLD_PLACED,
        HOLD_CONVERTED,
        HOLD_EXTENDED,
        HOLD_TERMINAL,
    ] {
        assert!(incumbent.contains(&flat(sql)), "{sql}");
    }
}

/// The tenant and user decide who may change the listing afterwards.
#[cfg(feature = "native-postgres")]
#[test]
fn marketplace_changes_a_listing_as_the_incumbent_does() {
    let context = crate::postgres::system("acc_seller");
    let audit = &context.audit;
    assert_eq!(audit.for_account_id, "acc_seller");
    assert!(context.trace_id.is_none() && context.span_id.is_none());
    let runtime = include_str!("../../../../api/runtime.ts");
    for line in [
        format!(
            "const SELLER_LISTING_TENANT_ID = \"{}\" as TenantId;\n",
            audit.tenant_id
        ),
        format!(
            "const MARKETPLACE_SYSTEM_USER_ID = \"{}\" as UserId;\n",
            audit.performed_by_user_id
        ),
        "function createMarketplaceSystemContext(accountId: string): EventStoreContext {
  return {
    tenantId: SELLER_LISTING_TENANT_ID,
    audit: {
      performedByUserId: MARKETPLACE_SYSTEM_USER_ID,
      forAccountId: accountId as AccountId,
    },
  };
}
"
        .into(),
    ] {
        assert!(runtime.contains(&line));
    }
}
#[test]
fn a_location_is_written_with_its_address_as_json() {
    let data = json!({
        "storageLocationId": "loc_1", "accountId": "acc_1", "name": "Main",
        "shipFromCode": "CHI", "shipFromAddress": { "city": "Chicago" },
    });
    let created = planned("inventory.storage-location.created", data.clone());
    assert_eq!(created.first.sql, LOCATION_CREATED);
    let address = r#"{"city":"Chicago"}"#;
    assert_eq!(
        created.first.values,
        some(&["loc_1", "acc_1", "Main", "CHI", address, "7", AT])
    );
    assert_eq!(created.then, Then::Nothing);
    let updated = planned("inventory.storage-location.updated", data);
    assert_eq!(
        updated.first.values,
        some(&["loc_1", "Main", "CHI", address, AT, "7"])
    );
    // `JSON.stringify(undefined)` binds NULL and `JSON.stringify(null)` is JSON.
    let updated = planned("inventory.storage-location.updated", json!({}));
    assert_eq!(updated.first.values[3], None);
    let nulled = json!({ "shipFromAddress": null });
    let updated = planned("inventory.storage-location.updated", nulled);
    assert_eq!(updated.first.values[3].as_deref(), Some("null"));
    let archived = json!({ "storageLocationId": "loc_1" });
    let archived = planned("inventory.storage-location.archived", archived);
    assert_eq!(archived.first.values, some(&["loc_1", AT, "7"]));
}

#[test]
fn an_item_is_reconciled_once_it_is_written() {
    let data = json!({
        "itemId": "inv_1", "accountId": "acc_1", "catalogItemId": "cat_1", "productId": "cat_1::",
        "selectedOptions": [{ "dimensionId": "d", "optionId": "o" }], "gradedCard": null,
        "storageLocationId": "loc_1", "totalQuantity": 4, "acquisitionCostAmount": "1.50",
        "acquisitionCostCurrencyCode": "USD",
    });
    let created = planned("inventory.item.created", data.clone());
    let options = r#"[{"dimensionId":"d","optionId":"o"}]"#;
    let mut values = some(&["inv_1", "acc_1", "cat_1", "cat_1::", options]);
    values.push(None);
    values.extend(some(&["loc_1", "4", "1.50", "USD", "7", AT]));
    assert_eq!(created.first.values, values);
    assert_eq!(created.then, Then::Reconcile(Some("inv_1".into())));
    // Options that are not a list are none, and only an object is a graded card.
    let odd = json!({ "selectedOptions": {}, "gradedCard": "PSA 10" });
    let odd = planned("inventory.item.created", with(data.clone(), odd));
    assert_eq!(odd.first.values[4].as_deref(), Some("[]"));
    assert_eq!(odd.first.values[5], None);
    let card = json!({ "gradedCard": { "grade": "10" } });
    let card = planned("inventory.item.created", with(data, card));
    assert_eq!(card.first.values[5].as_deref(), Some(r#"{"grade":"10"}"#));

    let adjusted = json!({ "itemId": "inv_1", "quantityDelta": -2 });
    let adjusted = planned("inventory.item.adjusted", adjusted);
    assert_eq!(adjusted.first.values, some(&["inv_1", "-2", AT, "7"]));
    assert_eq!(adjusted.then, Then::Reconcile(Some("inv_1".into())));
}

#[test]
fn shipped_units_reconcile_when_their_hold_ends() {
    let shipped = json!({ "itemId": "inv_1", "quantityDelta": -2, "reasonCode": "sale-consumed" });
    let shipped = planned("inventory.item.adjusted", shipped);
    assert_eq!(shipped.first.values, some(&["inv_1", "-2", AT, "7"]));
    assert_eq!(shipped.then, Then::Nothing);
    for reason in [
        json!(null),
        json!(5),
        json!(["sale-consumed"]),
        json!("count"),
    ] {
        let other = json!({ "itemId": "inv_1", "quantityDelta": -2, "reasonCode": reason });
        let other = planned("inventory.item.adjusted", other);
        assert_eq!(other.then, Then::Reconcile(Some("inv_1".into())));
    }
}

#[test]
fn a_hold_without_a_purpose_has_one_from_its_reason() {
    let data = json!({
        "holdId": "hold_1", "accountId": "acc_1", "itemId": "inv_1", "quantity": 2,
        "purpose": "checkout", "sourceRef": { "id": "chk_1" }, "expiresAt": AT,
        "reason": "Ordering commitment",
    });
    let placed = planned("inventory.hold.placed", data.clone());
    let source = r#"{"id":"chk_1"}"#;
    assert_eq!(
        placed.first.values,
        some(&[
            "hold_1", "acc_1", "inv_1", "2", "checkout", source, AT, "7", AT
        ])
    );
    assert_eq!(placed.then, Then::Reconcile(Some("inv_1".into())));
    for (reason, purpose) in [("Ordering commitment", "order"), ("Damaged", "manual")] {
        let legacy = json!({ "purpose": null, "reason": reason });
        let placed = planned("inventory.hold.placed", with(data.clone(), legacy));
        assert_eq!(placed.first.values[4].as_deref(), Some(purpose));
        assert_eq!(placed.first.values[5..7], [None, None]);
    }
    let converted = planned("inventory.hold.converted", data.clone());
    assert_eq!(
        converted.first.values,
        some(&["hold_1", "checkout", source, AT, AT, "7"])
    );
    let extended = planned("inventory.hold.extended", data);
    assert_eq!(extended.first.values, some(&["hold_1", AT, AT, "7"]));
    assert_eq!(extended.then, Then::Nothing);
}

#[test]
fn an_ended_hold_reconciles_the_item_it_held() {
    let data = json!({
        "holdId": "hold_1", "releasedAt": "r", "expiredAt": "e", "consumedAt": "c",
        "releaseReason": "why",
    });
    let released = planned("inventory.hold.released", data.clone());
    assert_eq!(
        released.first.values,
        some(&["hold_1", "released", "r", "why", AT, "7"])
    );
    let expired = planned("inventory.hold.expired", data.clone());
    assert_eq!(
        expired.first.values,
        some(&["hold_1", "expired", "e", "checkout-expired", AT, "7"])
    );
    let consumed = planned("inventory.hold.consumed", data);
    let mut values = some(&["hold_1", "consumed", "c"]);
    values.push(None);
    values.extend(some(&[AT, "7"]));
    assert_eq!(consumed.first.values, values);
    for plan in [released, expired, consumed] {
        assert_eq!(plan.first.sql, HOLD_TERMINAL);
        assert_eq!(plan.then, Then::ReconcileReturned);
    }
}

#[test]
fn a_value_no_command_writes_stalls() {
    assert_eq!(plan("inventory.item.consumed", &json!([]), 1, AT), Ok(None));
    for (kind, data) in [
        ("inventory.item.created", json!([])),
        ("inventory.item.adjusted", json!({ "itemId": 1 })),
        ("inventory.hold.placed", json!({ "holdId": ["a"] })),
        ("inventory.hold.extended", json!({ "expiresAt": {} })),
    ] {
        assert_eq!(plan(kind, &data, 1, AT), Err(Stop::Stall), "{kind}");
    }
}

fn event(kind: &str, payload: Value) -> Fact {
    fact(&format!("marketplace.listing.{kind}"), payload)
}

fn created(extra: Value) -> Fact {
    let data = json!({
        "listingId": "lst_1", "accountId": "acc_1", "inventoryItemId": "inv_1", "catalogItemId": "cat_1",
        "productId": "cat_1::", "selectedOptions": [], "priceAmount": "10.00", "priceCurrencyCode": "USD",
        "productMeasureSnapshot": { "measureVersion": "pm_1" }, "gradedCard": null, "quantityCap": 2,
        "evidence": [],
    });
    event("created", with(data, extra))
}

fn over(history: Vec<Fact>) -> Result<Option<Listing>, Stop> {
    Listing::fold(&history, "lst_1", "inv_1")
}

fn listed(extra: Value, after: Vec<Fact>) -> Listing {
    let mut history = vec![created(extra), event("published", json!({}))];
    history.extend(after);
    over(history).unwrap().unwrap()
}

fn short(extra: Value) -> Fact {
    event(
        "paused",
        with(json!({ "reason": "inventory-capacity" }), extra),
    )
}

#[test]
fn only_a_native_listing_a_shortage_paused_recovers() {
    let none = || json!({});
    let shortage = listed(none(), vec![short(none())]);
    assert_eq!(shortage.status, Status::Paused);
    assert!(shortage.recovers());
    let active = listed(none(), vec![]);
    assert_eq!((active.status, active.cap), (Status::Active, 2));
    let by_seller = event("paused", json!({ "reason": "seller" }));
    let removed = event("withdrawn", none());
    for listing in [
        active,
        listed(none(), vec![by_seller]),
        listed(none(), vec![event("paused", none())]),
        listed(none(), vec![short(none()), event("published", none())]),
        listed(none(), vec![short(none()), removed]),
    ] {
        assert!(!listing.recovers());
    }
    let unexplained = listed(none(), vec![event("paused", none())]);
    assert!(unexplained.paused_for(SELLER));
    let capped = event("quantity-cap-updated", json!({ "quantityCap": 5 }));
    assert_eq!(listed(none(), vec![capped]).cap, 5);
    // A listing never created is passed over.
    assert_eq!(over(vec![]), Ok(None));
}

#[test]
fn a_sold_out_listing_is_not_one_a_shortage_paused() {
    let sold = |more: Value| event("paused", with(json!({ "reason": SOLD }), more));
    let waiting = listed(
        json!({}),
        vec![sold(json!({ "reasonBeforeSold": "seller" }))],
    );
    assert_eq!((waiting.status, waiting.cap), (Status::Paused, 2));
    assert!(waiting.sold_out() && !waiting.recovers());
    assert!(waiting.waits_for("seller") && !waiting.waits_for("channel-inbound-dark"));
    let alone = listed(json!({}), vec![sold(json!({}))]);
    assert!(alone.sold_out() && !alone.recovers() && !alone.waits_for("seller"));

    // Units it offers again wait for stock like those of any other.
    let restocked = listed(json!({}), vec![sold(json!({})), short(json!({}))]);
    assert!(!restocked.sold_out() && restocked.recovers());
    for ends in ["published", "withdrawn"] {
        let first = sold(json!({ "reasonBeforeSold": "seller" }));
        let ended = listed(json!({}), vec![first, event(ends, json!({}))]);
        assert!(!ended.sold_out() && !ended.waits_for("seller"));
    }
}

#[test]
fn a_listing_says_once_what_it_waits_for() {
    let blocked = |block: Value| {
        let paused = short(json!({ "inventoryCapacityRecoveryBlock": block }));
        listed(json!({}), vec![short(json!({})), paused])
    };
    let says = json!({
        "reason": "inventory-capacity", "inventoryCapacityRecoveryBlock": "seller-away",
    });
    assert_eq!(blocked(json!("seller-away")).blocked("seller-away"), None);
    for standing in [json!("price-incomplete"), json!(null)] {
        assert_eq!(blocked(standing).blocked("seller-away"), Some(says.clone()));
    }
    assert!(blocked(json!("seller-away")).recovers());
}

#[test]
fn a_listing_reads_what_a_publication_needs() {
    let plain = listed(json!({}), vec![]);
    assert_eq!(plain.price(), Ok(Some("10.00")));
    assert!(plain.measured() && plain.certified() && !plain.graded());
    let priced = json!({ "priceAmount": null, "priceCurrencyCode": "USD" });
    let unpriced = listed(json!({}), vec![event("price-updated", priced)]);
    assert_eq!(unpriced.price(), Ok(None));
    assert!(!listed(json!({ "productMeasureSnapshot": null }), vec![]).measured());

    let card = json!({ "gradedCard": { "certificationNumber": "" } });
    let uncertified = listed(card.clone(), vec![]);
    assert!(uncertified.graded() && !uncertified.certified());
    let number = event(
        "certification-number-set",
        json!({ "certificationNumber": "12345678" }),
    );
    assert!(listed(card, vec![number]).certified());

    let options = json!({ "selectedOptions": [{ "dimensionId": "d", "optionId": "o" }] });
    assert_eq!(
        listed(options, vec![]).options(),
        Ok(Some(vec![("d", "o")]))
    );
    let older = listed(json!({ "selectedOptions": null }), vec![]);
    assert_eq!(older.options(), Ok(None));
    let odd = listed(json!({ "selectedOptions": [{}] }), vec![]);
    assert_eq!(odd.options(), Err(Stop::Stall));
}

#[test]
fn a_listing_that_is_not_the_one_read_stalls() {
    for extra in [
        json!({ "listingId": "lst_2" }),
        json!({ "inventoryItemId": "inv_2" }),
        json!({ "quantityCap": 0 }),
        json!({ "quantityCap": 1.5 }),
        json!({ "gradedCard": "PSA 10" }),
    ] {
        assert_eq!(
            over(vec![created(extra.clone())]),
            Err(Stop::Stall),
            "{extra}"
        );
    }
    // What the incumbent's own fold throws on.
    let unknown = event("archived", json!({}));
    assert_eq!(over(vec![created(json!({})), unknown]), Err(Stop::Poison));
}

#[test]
fn a_registry_lists_every_listing_once_in_order() {
    let stream = "marketplace.inventory-listing-capacity-inv_1";
    assert_eq!(listing::capacity_stream("inv_1"), Ok(stream.into()));
    assert_eq!(listing::capacity_stream(" inv_1"), Err(Stop::Stall));
    let registered = |item: &str, ids: Value| {
        fact(
            listing::REGISTERED,
            json!({ "inventoryItemId": item, "listingIds": ids }),
        )
    };
    let committed = json!({ "inventoryItemId": "inv_1", "listingId": "lst_a", "quantityCap": 1 });
    let history = [
        registered("inv_1", json!(["lst_c", "lst_a"])),
        fact(listing::COMMITTED, committed),
        registered("inv_1", json!(["lst_b"])),
    ];
    let ids = listing::registry(&history, "inv_1").unwrap();
    assert_eq!(ids, ["lst_a", "lst_b", "lst_c"]);
    assert_eq!(listing::registry(&[], "inv_1"), Ok(vec![]));
    for odd in [
        registered("inv_2", json!(["lst_a"])),
        registered("inv_1", json!([" lst_a"])),
        registered("inv_1", json!("lst_a")),
        fact(
            "marketplace.inventory-listing.other",
            json!({ "inventoryItemId": "inv_1" }),
        ),
    ] {
        assert_eq!(listing::registry(&[odd], "inv_1"), Err(Stop::Stall));
    }
}

#[test]
fn one_listing_sells_what_is_left_and_several_must_all_be_in_stock() {
    for (caps, supply, fits) in [
        (&[][..], 0, true),
        (&[4], 4, true),
        (&[4], 1, true),
        (&[4], 0, false),
        (&[1], -1, false),
        (&[2, 1], 3, true),
        (&[2, 1], 2, false),
    ] {
        assert_eq!(listing::fit(caps, supply), fits, "{caps:?} {supply}");
    }
}

#[test]
fn only_the_listings_side_makes_a_seller_away() {
    let side = |kind: &str| {
        fact(
            &format!("marketplace.seller-listing-availability.{kind}"),
            json!({}),
        )
    };
    assert_eq!(listing::away(&[]), Ok(false));
    assert_eq!(
        listing::away(&[side("disabled"), side("offers-enabled")]),
        Ok(true)
    );
    assert_eq!(
        listing::away(&[side("disabled"), side("enabled")]),
        Ok(false)
    );
    assert_eq!(listing::away(&[side("offers-disabled")]), Ok(false));
    assert_eq!(listing::away(&[side("closed")]), Err(Stop::Poison));
}

fn launch() -> Policy {
    Policy::read(&serde_json::from_str(launch::POLICY).unwrap()).unwrap()
}

fn facts<'a>() -> Facts<'a> {
    Facts {
        catalog_item: "cat_1",
        product: "cat_1::",
        blueprint: None,
        categories: &[],
        options: Some(&[]),
        graded: false,
        price: "10.00",
        reviews: 0,
        badges: &[],
    }
}

fn asked(policy: &Policy, facts: &Facts<'_>) -> Snapshot {
    let snapshot = policy.snapshot(&Document::default(), facts, AT);
    snapshot.unwrap().unwrap()
}

fn matched(policy: &Policy, facts: &Facts<'_>) -> Value {
    let snapshot = asked(policy, facts);
    snapshot.stored["matchedRuleIds"].clone()
}

#[test]
fn the_launch_policy_hashes_as_the_incumbents() {
    assert_eq!(launch().hash().unwrap(), launch::HASH);
}

#[test]
fn the_launch_policy_asks_for_what_a_listing_is() {
    let policy = launch();
    let mint = [("dim_seed_condition", "chc_seed_condition_mint")];
    assert_eq!(matched(&policy, &facts()), json!([]));
    let is = |edit: fn(&mut Facts<'_>)| {
        let mut facts = facts();
        edit(&mut facts);
        matched(&policy, &facts)
    };
    assert_eq!(is(|f| f.graded = true), json!(["graded-item-views"]));
    assert_eq!(is(|f| f.price = "249.99"), json!([]));
    assert_eq!(is(|f| f.price = "250.0"), json!(["high-dollar-evidence"]));
    assert_eq!(is(|f| f.price = "a lot"), json!([]));
    let mint = Facts {
        options: Some(&mint),
        ..facts()
    };
    assert_eq!(matched(&policy, &mint), json!(["condition-mint"]));

    let graded = Facts {
        graded: true,
        price: "300.00",
        ..facts()
    };
    let document = Document {
        id: Some("pol_1".into()),
        version: Some(3),
    };
    let snapshot = policy.snapshot(&document, &graded, AT).unwrap().unwrap();
    let slots: Vec<&str> = snapshot
        .requirements
        .required_slots
        .iter()
        .map(|slot| slot.slot_id.as_str())
        .collect();
    assert_eq!(slots, ["back", "front"]);
    let stored = &snapshot.stored;
    assert_eq!(stored["policyId"], "pol_1");
    assert_eq!(stored["policyVersion"], 3);
    assert_eq!(stored["policyHash"], launch::HASH);
    assert_eq!(stored["evaluatedAt"], AT);
    assert_eq!(stored["requirements"]["minimumPhotoCount"], 2);
    assert_eq!(
        stored["requirements"]["sellerTrustRequirements"],
        json!([{
            "ruleId": "high-dollar-evidence", "satisfaction": "any", "minimumReviewCount": 3,
            "acceptedBadgeKeys": ["trusted-seller"],
        }])
    );
    // The hash does not cover when it was evaluated.
    let later = policy.snapshot(&document, &graded, "2027-01-01T00:00:00.000Z");
    assert_eq!(
        later.unwrap().unwrap().stored["requirementHash"],
        stored["requirementHash"]
    );
}

#[test]
fn the_launch_policy_asks_for_both_sides_of_a_damaged_card() {
    let policy = launch();
    let damaged = [("dim_seed_condition", "chc_seed_condition_damaged")];
    let poor = [("dim_seed_condition", "chc_seed_condition_poor")];
    let high = json!(["condition-damaged", "high-dollar-evidence"]);
    for (price, rules) in [("10.00", json!(["condition-damaged"])), ("250.00", high)] {
        let facts = Facts {
            options: Some(&damaged),
            price,
            ..facts()
        };
        let requirements = asked(&policy, &facts).stored["requirements"].clone();
        assert_eq!(matched(&policy, &facts), rules);
        assert_eq!(requirements["minimumPhotoCount"], 2);
        let slots = requirements["requiredSlots"].as_array().unwrap();
        let sides: Vec<&Value> = slots.iter().map(|slot| &slot["slotId"]).collect();
        assert_eq!(sides, ["back", "front"]);
    }
    let poor = Facts {
        options: Some(&poor),
        price: "249.99",
        ..facts()
    };
    assert_eq!(matched(&policy, &poor), json!([]));
}

#[test]
fn the_launch_policy_takes_a_cgc_number_of_seven_to_thirteen_digits() {
    let cgc = [("dim_seed_grading_company", "chc_seed_grading_company_cgc")];
    let graded = Facts {
        graded: true,
        options: Some(&cgc),
        ..facts()
    };
    let snapshot = asked(&launch(), &graded);
    let format = Digits {
        minimum_digits: 7,
        maximum_digits: 13,
    };
    assert_eq!(snapshot.certificates, [format]);
}
/// A policy of rules, each this selector and outcome over an empty one.
fn policy(rules: Value) -> Result<Policy, Stop> {
    let rules: Vec<Value> = rules
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .map(|(index, rule)| {
            let selector = json!({
                "catalogItemIds": [], "productIds": [], "blueprintIds": [], "categoryIds": [], "options": [],
                "gradedItem": null, "priceBand": null,
                "seller": { "minimumReviewCount": null, "badgeKeys": [], "riskLevels": [] },
            });
            let outcome = json!({
                "minimumPhotoCount": 0, "requiredSlots": [], "sellerTrust": null, "buyerAcknowledgment": "none",
            });
            json!({
                "ruleId": rule.get("ruleId").cloned().unwrap_or(json!(format!("rule-{index}"))),
                "explanationCode": "why",
                "priority": rule.get("priority").cloned().unwrap_or(json!(index)),
                "selector": with(selector, rule.get("selector").cloned().unwrap_or(json!({}))),
                "outcome": with(outcome, rule.get("outcome").cloned().unwrap_or(json!({}))),
            })
        })
        .collect();
    Policy::read(&json!({ "schemaVersion": 1, "rules": rules }))
}

fn slot(extra: Value) -> Value {
    let slot = json!({
        "slotId": "front", "viewKind": "front", "minimumWidthPixels": null, "minimumHeightPixels": null,
        "maximumAgeHours": null,
    });
    with(slot, extra)
}

#[test]
fn options_a_listing_never_recorded_stop_only_a_rule_that_reads_them() {
    let older = Facts {
        options: None,
        ..facts()
    };
    let stops = |selector: Value| {
        let policy = policy(json!([{ "selector": selector }])).unwrap();
        let snapshot = policy.snapshot(&Document::default(), &older, AT);
        snapshot.unwrap().is_none()
    };
    let options = json!([{ "dimensionId": "d", "optionId": "o" }]);
    assert!(stops(json!({ "options": options.clone() })));
    assert!(stops(
        json!({ "options": options.clone(), "gradedItem": true })
    ));
    assert!(!stops(
        json!({ "options": options, "productIds": ["cat_2::"] })
    ));
    assert!(!stops(json!({ "gradedItem": true })));
    // The policy the incumbent is compiled with asks about condition.
    let launched = launch().snapshot(&Document::default(), &older, AT);
    assert!(launched.unwrap().is_none());
}

#[test]
fn each_part_of_a_selector_must_match() {
    let categories = ["cat_a".to_owned(), "cat_b".to_owned()];
    let badges = ["trusted-seller".to_owned()];
    let facts = Facts {
        blueprint: Some("bp_1"),
        categories: &categories,
        options: Some(&[("d", "o"), ("e", "p")]),
        reviews: 5,
        badges: &badges,
        ..facts()
    };
    let hits = |selector: Value| {
        let policy = policy(json!([{ "selector": selector }])).unwrap();
        matched(&policy, &facts) == json!(["rule-0"])
    };
    let option = |id: &str| json!({ "dimensionId": "d", "optionId": id });
    for (selector, expected) in [
        (json!({}), true),
        (json!({ "catalogItemIds": ["cat_1", "cat_2"] }), true),
        (json!({ "catalogItemIds": ["cat_2"] }), false),
        (json!({ "productIds": ["cat_2::"] }), false),
        (json!({ "blueprintIds": ["bp_1"] }), true),
        (json!({ "blueprintIds": ["bp_2"] }), false),
        (json!({ "categoryIds": ["cat_b", "cat_c"] }), true),
        (json!({ "categoryIds": ["cat_c"] }), false),
        (json!({ "options": [option("o")] }), true),
        (json!({ "options": [option("o"), option("p")] }), false),
        (json!({ "gradedItem": false }), true),
        (json!({ "gradedItem": true }), false),
        (
            json!({ "priceBand": { "minimumAmount": "10.00", "maximumAmount": "10.01" } }),
            true,
        ),
        (
            json!({ "priceBand": { "minimumAmount": null, "maximumAmount": "10.00" } }),
            false,
        ),
        (
            json!({ "seller": { "minimumReviewCount": 5, "badgeKeys": ["trusted-seller"], "riskLevels": [] } }),
            true,
        ),
        (
            json!({ "seller": { "minimumReviewCount": 6, "badgeKeys": [], "riskLevels": [] } }),
            false,
        ),
        (
            json!({ "seller": { "minimumReviewCount": null, "badgeKeys": ["new"], "riskLevels": [] } }),
            false,
        ),
        // No evaluation knows a seller's risk.
        (
            json!({ "seller": { "minimumReviewCount": null, "badgeKeys": [], "riskLevels": ["low"] } }),
            false,
        ),
    ] {
        assert_eq!(hits(selector.clone()), expected, "{selector}");
    }
}

const RESOLVER: &str = include_str!("../../../../api/evidence-requirement-resolver.ts");
const EVIDENCE: &str = include_str!("../../../../../listing-evidence-policy/domain/policy.ts");
const GROUPS: &str = include_str!(
    "../../../../../../../../infrastructure/bounded-context-runtime/projection-groups.ts"
);
const SUBSCRIPTIONS: &str = include_str!(
    "../../../../../../../../infrastructure/bounded-context-runtime/subscription-store.ts"
);

/// The incumbent's text that says when an item's Catalog facts may still arrive.
#[test]
fn what_the_catalog_may_still_say_is_the_incumbent_text() {
    let pins = [
        (
            RESOLVER,
            "/**\n * True while a published item",
            "\n}\n",
            0xc92a_6f10_327d_77a7,
        ),
        (
            EVIDENCE,
            "/** Whether the rule would match under some",
            "\n}\n",
            0x54c7_86eb_51fb_0b0c,
        ),
        (
            GROUPS,
            "export function projectionGroupRowsIncompleteSql(",
            "\n}\n",
            0x6935_7d30_3057_bdb2,
        ),
        (
            SUBSCRIPTIONS,
            "const subscriptionAppliedSql =",
            "`;\n",
            0xa9bf_2283_7bd2_7286,
        ),
        (
            SUBSCRIPTIONS,
            "export function subscriptionCheckpointsRequireRecoverySql(",
            "\n}\n",
            0xb54f_01fe_3510_31b5,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin)| {
            let start = text.find(from).unwrap_or_else(|| panic!("{from}"));
            let end = text[start..].find(to).unwrap_or_else(|| panic!("{to}"));
            let hash = text[start..start + end]
                .bytes()
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from}: {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

/// While an item's Catalog facts may still arrive, a rule waits if only they keep it from matching.
#[test]
fn a_rule_waits_for_what_the_catalog_may_still_say() {
    let categories = ["cat_a".to_owned()];
    let facts = Facts {
        categories: &categories,
        options: Some(&[("d", "o")]),
        ..facts()
    };
    let waits = |facts: &Facts<'_>, selectors: &[Value]| {
        let rules: Vec<Value> = selectors
            .iter()
            .map(|selector| json!({ "selector": selector }))
            .collect();
        policy(rules.into()).unwrap().awaits(facts)
    };
    let option = |id: &str| json!([{ "dimensionId": "d", "optionId": id }]);
    let high = json!({ "minimumAmount": "10.01", "maximumAmount": null });
    for (selector, expected) in [
        (json!({}), false),
        (json!({ "blueprintIds": ["bp_1"] }), true),
        (json!({ "categoryIds": ["cat_a"] }), false),
        (json!({ "categoryIds": ["cat_b"] }), true),
        (
            json!({ "categoryIds": ["cat_a"], "blueprintIds": ["bp_1"] }),
            true,
        ),
        (
            json!({ "categoryIds": ["cat_b"], "catalogItemIds": ["cat_2"] }),
            false,
        ),
        (
            json!({ "categoryIds": ["cat_b"], "productIds": ["cat_2::"] }),
            false,
        ),
        (
            json!({ "categoryIds": ["cat_b"], "options": option("o") }),
            true,
        ),
        (
            json!({ "categoryIds": ["cat_b"], "options": option("p") }),
            false,
        ),
        (
            json!({ "categoryIds": ["cat_b"], "gradedItem": true }),
            false,
        ),
        (
            json!({ "categoryIds": ["cat_b"], "priceBand": high }),
            false,
        ),
    ] {
        let waiting = waits(&facts, std::slice::from_ref(&selector));
        assert_eq!(waiting, Some(expected), "{selector}");
    }
    let price = Facts {
        price: "ten",
        ..facts.clone()
    };
    let category = json!({ "categoryIds": ["cat_b"] });
    assert_eq!(waits(&price, std::slice::from_ref(&category)), Some(false));
    assert_eq!(launch().awaits(&facts), Some(false));

    // Whichever comes first: one that waits, or one that reads options nobody recorded.
    let older = Facts {
        options: None,
        ..facts.clone()
    };
    let reads = json!({ "options": option("o") });
    let hidden = json!({ "options": option("o"), "categoryIds": ["cat_b"] });
    assert_eq!(waits(&older, std::slice::from_ref(&reads)), None);
    assert_eq!(waits(&older, std::slice::from_ref(&hidden)), None);
    assert_eq!(
        waits(&older, &[category.clone(), reads.clone()]),
        Some(true)
    );
    assert_eq!(waits(&older, &[reads, category]), None);
}

#[test]
fn rules_that_share_a_slot_ask_for_the_stricter() {
    let policy = policy(json!([
        { "outcome": { "requiredSlots": [slot(json!({ "minimumWidthPixels": 100, "maximumAgeHours": 48 }))] } },
        { "outcome": { "minimumPhotoCount": 1, "buyerAcknowledgment": "required",
            "requiredSlots": [slot(json!({ "minimumWidthPixels": 50, "minimumHeightPixels": 80 }))] } },
        { "outcome": { "requiredSlots": [slot(json!({ "slotId": "back", "maximumAgeHours": 24 })),
            slot(json!({ "maximumAgeHours": 24 }))] } },
    ]))
    .unwrap();
    let snapshot = asked(&policy, &facts());
    let requirements = &snapshot.stored["requirements"];
    assert_eq!(
        requirements["requiredSlots"],
        json!([
            slot(json!({ "slotId": "back", "maximumAgeHours": 24 })),
            slot(
                json!({ "minimumWidthPixels": 100, "minimumHeightPixels": 80, "maximumAgeHours": 24 })
            ),
        ])
    );
    assert_eq!(requirements["minimumPhotoCount"], 2);
    assert_eq!(requirements["buyerAcknowledgment"], "required");
    assert_eq!(snapshot.stored["explanationCodes"], json!(["why"]));
}

/// Every rule that matches has its say, and none of it is in what is stored.
#[test]
fn a_graded_card_takes_each_matching_rules_certificate_format() {
    let digits = |least, most| json!({ "minimumDigits": least, "maximumDigits": most });
    let policy = policy(json!([
        { "outcome": { "certificateNumber": digits(8, 10) } },
        { "selector": { "gradedItem": false }, "outcome": { "certificateNumber": digits(1, 2) } },
        { "outcome": { "minimumPhotoCount": 1 } },
        { "outcome": { "certificateNumber": digits(8, 10) } },
        { "outcome": { "certificateNumber": digits(7, 9) } },
    ]))
    .unwrap();
    let graded = Facts {
        graded: true,
        ..facts()
    };
    let snapshot = asked(&policy, &graded);
    let format = |minimum_digits, maximum_digits| Digits {
        minimum_digits,
        maximum_digits,
    };
    let formats = [format(8, 10), format(8, 10), format(7, 9)];
    assert_eq!(snapshot.certificates, formats);
    assert!(!snapshot.stored.to_string().contains("Digits"));
}

#[test]
fn a_policy_the_incumbent_would_rewrite_is_refused() {
    let named = |selector: Value| policy(json!([{ "selector": selector }]));
    assert!(policy(json!([])).is_ok());
    for refused in [
        policy(json!([{ "priority": 2 }, { "priority": 1 }])),
        policy(json!([{ "ruleId": "b", "priority": 1 }, { "ruleId": "a", "priority": 1 }])),
        named(json!({ "productIds": ["b", "a"] })),
        named(json!({ "productIds": ["a", "a"] })),
        named(json!({ "productIds": [" a"] })),
        named(json!({ "priceBand": { "minimumAmount": "10", "maximumAmount": null } })),
        named(json!({ "options": [
            { "dimensionId": "d", "optionId": "p" }, { "dimensionId": "d", "optionId": "o" },
        ] })),
        Policy::read(&json!({ "schemaVersion": 2, "rules": [] })),
        Policy::read(&json!({ "rules": [] })),
    ] {
        assert_eq!(refused.map(|_| ()), Err(Stop::Stall));
    }
}

fn photo(id: &str, extra: Value) -> Value {
    let photo = json!({
        "photoId": id, "slotId": "front", "viewKind": "front", "uploadedAt": AT,
        "assetSet": { "sourceHash": id, "source": { "width": 100, "height": 100 } },
    });
    with(photo, extra)
}

fn proves(slots: Value, history: &[Fact], reviews: i64) -> bool {
    let trust = json!({
        "satisfaction": "any", "minimumReviewCount": 3, "acceptedBadgeKeys": ["trusted-seller"],
    });
    let trust = if reviews < 0 { json!(null) } else { trust };
    let outcome = json!({ "requiredSlots": slots, "sellerTrust": trust });
    let policy = policy(json!([{ "outcome": outcome }])).unwrap();
    let snapshot = asked(&policy, &facts());
    let photos = readiness::photos(history).unwrap();
    readiness::ready(&snapshot.requirements, &photos, reviews, &[], AT_MS).unwrap()
}

#[test]
fn photos_follow_the_listings_history() {
    let one = || created(json!({ "evidence": [photo("a", json!({}))] }));
    let front = || json!([slot(json!({}))]);
    assert!(!proves(front(), &[created(json!({}))], -1));
    assert!(proves(front(), &[one()], -1));
    let removed = event("photo-removed", json!({ "photoId": "a" }));
    assert!(!proves(front(), &[one(), removed], -1));
    let replaced = |by: Value| {
        event(
            "photo-replaced",
            json!({ "replacedPhotoId": "a", "photo": photo("b", by) }),
        )
    };
    assert!(proves(front(), &[one(), replaced(json!({}))], -1));
    let moved = replaced(json!({ "slotId": "back" }));
    assert!(!proves(front(), &[one(), moved], -1));
    let classified =
        json!({ "photoId": "a", "slotId": "back", "viewKind": null, "capturedAt": null });
    let classified = event("photo-classified", classified);
    assert!(!proves(front(), &[one(), classified], -1));
    let added =
        json!({ "evidence": [photo("a", json!({ "slotId": null })), photo("c", json!({}))] });
    assert!(proves(front(), &[one(), event("photos-added", added)], -1));
    let odd = created(json!({ "evidence": [{ "photoId": "a" }] }));
    assert_eq!(readiness::photos(&[odd]), Err(Stop::Stall));
}

#[test]
fn a_slot_says_which_photo_fills_it_or_why_none_does() {
    use readiness::Unmet::*;
    let told = |slots: Value, least: u32, photos: Value, now: Option<i64>| {
        let outcome = json!({ "requiredSlots": slots, "minimumPhotoCount": least });
        let policy = policy(json!([{ "outcome": outcome }])).unwrap();
        let snapshot = asked(&policy, &facts());
        let photos = readiness::photos(&[created(json!({ "evidence": photos }))]).unwrap();
        let told = readiness::coverage(&snapshot.requirements, &photos, now).unwrap();
        let slots: Vec<_> = told
            .slots
            .iter()
            .map(|filled| filled.photo.map(str::to_owned))
            .collect();
        (slots, Vec::from_iter(told.unmet), told.active)
    };
    let front = |extra: Value| json!([slot(extra)]);
    let other = |id: &str, extra: Value| photo(id, extra);
    let removed = other("r", json!({ "status": "removed" }));
    assert_eq!(
        told(
            front(json!({})),
            1,
            json!([removed, photo("a", json!({}))]),
            Some(AT_MS)
        ),
        (vec![Ok("a".into())], vec![], 1)
    );
    assert_eq!(
        told(front(json!({})), 2, json!([]), Some(AT_MS)),
        (
            vec![Err(SlotMissing)],
            vec![MinPhotoCountUnmet, SlotMissing],
            0
        )
    );
    // The first photo of the slot says why, unless a later one fills it.
    let back = other("b", json!({ "viewKind": "back" }));
    let small = || front(json!({ "minimumWidthPixels": 101 }));
    let wide = json!({ "sourceHash": "w", "source": { "width": 101, "height": 1 } });
    let wide = other("w", json!({ "assetSet": wide }));
    assert_eq!(
        told(small(), 0, json!([photo("a", json!({})), back]), None).0,
        [Err(SlotDimensionsTooSmall)]
    );
    assert_eq!(
        told(small(), 0, json!([back, wide]), None).0,
        [Ok("w".into())]
    );
    // Nothing is too old where no moment is named.
    let old = || {
        json!([other(
            "a",
            json!({ "capturedAt": "2020-01-01T00:00:00.000Z" })
        )])
    };
    let day = || front(json!({ "maximumAgeHours": 24 }));
    assert_eq!(told(day(), 0, old(), Some(AT_MS)).1, [SlotExpired]);
    assert_eq!(told(day(), 0, old(), None).1, []);
    // One image fills the first of two slots.
    let two = json!([
        slot(json!({ "slotId": "back", "viewKind": "back" })),
        slot(json!({}))
    ]);
    let same = json!({ "sourceHash": "a", "source": { "width": 1, "height": 1 } });
    let same = other(
        "b",
        json!({ "slotId": "back", "viewKind": "back", "assetSet": same }),
    );
    assert_eq!(
        told(two, 0, json!([photo("a", json!({})), same]), None),
        (
            vec![Ok("b".into()), Err(DuplicateSource)],
            vec![DuplicateSource],
            2
        )
    );
    let codes = json!([
        DuplicateSource,
        MinPhotoCountUnmet,
        SlotDimensionsTooSmall,
        SlotExpired,
        SlotMissing,
        SlotViewMismatch,
    ]);
    let words = [
        "duplicate-source",
        "min-photo-count-unmet",
        "slot-dimensions-too-small",
        "slot-expired",
        "slot-missing",
        "slot-view-mismatch",
    ];
    assert_eq!(codes, json!(words));
}

#[test]
fn a_photo_proves_a_slot_it_fits() {
    let with_photo = |extra: Value| [created(json!({ "evidence": [photo("a", extra)] }))];
    let asks = |extra: Value| json!([slot(extra)]);
    let any = || with_photo(json!({}));
    assert!(proves(
        asks(json!({ "minimumWidthPixels": 100, "maximumAgeHours": 1 })),
        &any(),
        -1
    ));
    assert!(!proves(
        asks(json!({ "minimumWidthPixels": 101 })),
        &any(),
        -1
    ));
    assert!(!proves(
        asks(json!({ "minimumHeightPixels": 101 })),
        &any(),
        -1
    ));
    // Another view does not, and none stated does.
    assert!(!proves(
        asks(json!({})),
        &with_photo(json!({ "viewKind": "back" })),
        -1
    ));
    assert!(proves(
        asks(json!({})),
        &with_photo(json!({ "viewKind": null })),
        -1
    ));
    // Age runs from when it was captured, else uploaded, and a time that is none
    // never expires.
    let day = || asks(json!({ "maximumAgeHours": 24 }));
    let at = |time: &str| with_photo(json!({ "capturedAt": time }));
    assert!(proves(day(), &at("2026-11-30T00:00:00.000Z"), -1));
    assert!(!proves(day(), &at("2026-11-29T23:59:59.999Z"), -1));
    assert!(proves(day(), &at(""), -1));
    // One this port cannot read is not guessed at.
    let policy = policy(json!([{ "outcome": { "requiredSlots": day() } }])).unwrap();
    let snapshot = asked(&policy, &facts());
    let photos = readiness::photos(&at("whenever")).unwrap();
    let unread = readiness::ready(&snapshot.requirements, &photos, 0, &[], AT_MS);
    assert_eq!(unread, Err(Stop::Stall));
    // One image is not two views.
    let two = json!([
        slot(json!({ "slotId": "back", "viewKind": "back" })),
        slot(json!({}))
    ]);
    let pair = |hash: &str| {
        let set = json!({ "sourceHash": hash, "source": { "width": 1, "height": 1 } });
        let back = json!({ "slotId": "back", "viewKind": "back", "assetSet": set });
        [created(
            json!({ "evidence": [photo("a", json!({})), photo("b", back)] }),
        )]
    };
    assert!(proves(two.clone(), &pair("b"), -1));
    assert!(!proves(two, &pair("a"), -1));
}

#[test]
fn a_seller_is_trusted_by_reviews_or_a_badge() {
    let none = [created(json!({}))];
    assert!(!proves(json!([]), &none, 2));
    assert!(proves(json!([]), &none, 3));
}

#[test]
fn the_requirements_on_record_are_the_last_ones() {
    let requirements = |hash: &str| json!({ "requirementHash": hash });
    let recorded = |kind: &str, hash: &str| {
        let payload = json!({ "evidenceRequirements": requirements(hash) });
        fact(kind, payload)
    };
    let mut history = vec![];
    assert_eq!(listing::required(&history), None);
    history.push(fact("marketplace.listing.created", json!({})));
    assert_eq!(listing::required(&history), None);
    history[0] = recorded("marketplace.listing.created", "a");
    history.push(fact(listing::PUBLISHED, json!({})));
    assert_eq!(listing::required(&history), Some("a"));
    history.push(recorded(listing::REFRESHED, "b"));
    history.push(recorded(listing::REFRESHED, "c"));
    history.push(fact(listing::PAUSED, json!({})));
    assert_eq!(listing::required(&history), Some("c"));
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_same_requirements_are_recorded_once() {
    let requirements = |hash: Value| json!({ "requirementHash": hash });
    let on_record = json!({ "evidenceRequirements": requirements("a".into()) });
    let history = [fact(listing::REFRESHED, on_record)];
    let is_recorded = |history: &[Fact], hash: Value| {
        postgres::refreshed_once(history, requirements(hash)).is_some()
    };
    assert!(!is_recorded(&history, "a".into()));
    assert!(is_recorded(&history, "b".into()));
    assert!(is_recorded(&[], "a".into()));
    assert!(is_recorded(&[], Value::Null));
}

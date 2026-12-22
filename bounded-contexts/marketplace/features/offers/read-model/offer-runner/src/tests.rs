use super::*;
use crate::matches::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const INCUMBENT: &str = include_str!("../../projection.ts");
const QUERIES: &str = include_str!("../../queries.ts");
const SHAPE: &str = include_str!("../../../api/response-shape.ts");
const SCHEMA: &str = include_str!("../../schema.ts");

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "marketplace.offer-ofr_1".into(),
        version: 4,
        position: 9,
        kind: format!("marketplace.offer.{kind}"),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn planned(kind: &str, payload: Value) -> Plan {
    plan(&fact(kind, payload)).unwrap().unwrap()
}

fn s(text: &str) -> Option<String> {
    Some(text.into())
}

fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        other => panic!("{other}"),
    }
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:marketplace:v1"));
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
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(found.len(), 1);
    let s = found[0];
    assert_eq!(s["subscriptionName"], json!(REPLAY.subscription));
    assert_eq!(s["handlerKind"], json!("projection"));
    assert_eq!(s["sourceContextName"], json!(REPLAY.source));
    assert_eq!(s["targetContextName"], json!(REPLAY.target));
    assert_eq!(s["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(s["checkpointKey"], json!(REPLAY.checkpoint));
    assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
    assert_eq!(
        s["checkpointBatchSize"],
        json!(REPLAY.checkpoint_stride.get())
    );
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["streamPrefixes"], json!(STREAM_PREFIXES));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let mut handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    handlers.sort_unstable();
    assert_eq!(handlers, EVENT_TYPES);
}

#[test]
fn the_context_declares_the_reset_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(groups[0]["projectionRevision"], json!(REPLAY.revision));
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
}

/// The columns this port reads for `offer.*`.
fn offer_columns(sql: &str) -> &str {
    let from = sql.find("offer.offer_id, ").unwrap();
    let last = "offer.updated_at,";
    &sql[from..from + sql[from..].find(last).unwrap() + last.len()]
}

/// Every statement with its binds is the incumbent text this crate ports, in
/// its order, so a change to any of them fails until the port is revisited.
#[test]
fn the_statements_are_the_incumbent_text() {
    let offer = OFFER_SQL.replace(offer_columns(OFFER_SQL), "offer.*,");
    let pinned = [
        (offer.as_str(), "    [offerId],"),
        (SELLERS_SQL, "    [productId],"),
        (BUYER_OFFERS_SQL, "      [buyerAccountId, cursor],"),
        (
            STATUS_SQL,
            "        [data.offerId, status, event.streamVersion, event.timing.recordedAt],",
        ),
        (
            EVALUATED_SQL,
            "        [event.data.offerId, event.streamVersion],",
        ),
        (
            POLICY_BOUND_SQL,
            "        [event.data.offerId, event.streamVersion],",
        ),
        (
            SUBMITTED_SQL,
            "        [
          data.offerId,
          data.buyerAccountId,
          data.catalogItemId,
          data.productId,
          data.itemTitle,
          data.itemSubtitle,
          JSON.stringify(Array.isArray(data.selectedOptions) ? data.selectedOptions : []),
          data.productSummary,
          JSON.stringify(data.shippingDestinationSnapshot),
          data.priceAmount,
          data.priceCurrencyCode ?? null,
          event.streamVersion,
          data.quantityRequested,
          event.timing.recordedAt,
        ],",
        ),
        (
            PRICE_SQL,
            "        [data.offerId, data.priceAmount, data.priceCurrencyCode, event.streamVersion, event.timing.recordedAt],",
        ),
        (
            ACCEPTED_SQL,
            "        [
          data.offerId,
          data.sellerAccountId,
          data.listingId,
          data.inventoryItemId,
          data.listingEvidencePolicyHash,
          data.listingEvidenceSnapshot.snapshotHash,
          data.priceAmount,
          data.priceCurrencyCode ?? null,
          event.streamVersion,
          data.acceptedAt,
        ],",
        ),
        (
            DECLINE_SQL,
            "        [
          data.sellerAccountId,
          data.buyerAccountId,
          data.listingId,
          data.productId,
          data.offerId,
          data.offerPriceAmount,
          data.offerPriceCurrencyCode,
          data.listingPriceAmount,
          data.listingPriceCurrencyCode,
          data.declinedAt,
          data.lowballCooldownUntil,
        ],",
        ),
        (
            DECLINED_SQL,
            "        [
          data.sellerAccountId,
          data.buyerAccountId,
          data.listingId,
          data.productId,
          data.lowballDeclineCount,
          data.lowballCooldownUntil ? data.offerPriceAmount : null,
          data.lowballCooldownUntil ? data.offerPriceCurrencyCode : null,
          data.lowballCooldownUntil,
          data.declinedAt,
        ],",
        ),
        (
            MUTED_SQL,
            "        [data.sellerAccountId, data.buyerAccountId, data.listingId, data.productId, data.mutedAt],",
        ),
        (
            UNMUTED_SQL,
            "        [data.sellerAccountId, data.buyerAccountId, data.listingId, data.unmutedAt],",
        ),
    ];
    let mut from = 0;
    for (sql, binds) in pinned {
        let text = format!("`{sql}`,\n{binds}\n");
        let at = INCUMBENT[from..]
            .find(&text)
            .unwrap_or_else(|| panic!("{text}"));
        from += at + text.len();
    }
    assert_eq!(INCUMBENT.matches("db.query").count(), 13);
    // The page the account and listing projections walk: after the last offer
    // read, until one comes back short.
    assert!(BUYER_OFFERS_SQL.ends_with(&format!("LIMIT {BUYER_OFFERS_PAGE}")));
    assert!(INCUMBENT.contains(
        "    if (result.rows.length === 0) return;
    for (const row of result.rows) await emitOfferPatch(db, event, row.offer_id, patchKeySuffix);
    cursor = result.rows[result.rows.length - 1]!.offer_id;
    if (result.rows.length < 100) return;"
    ));
    // Eight facts patch: the status changes through one helper.
    assert_eq!(
        INCUMBENT
            .matches("await emitOfferPatch(db, event, data.offerId);")
            .count(),
        6
    );
    assert!(INCUMBENT.contains(
        "      if (data.offerId) {\n        await emitOfferPatch(db, event, data.offerId);\n      }"
    ));
    for (kind, status) in [
        ("paused", "paused"),
        ("resumed", "submitted"),
        ("withdrawn", "withdrawn"),
    ] {
        assert!(INCUMBENT.contains(&format!(
            "    \"marketplace.offer.{kind}\": projectOfferStatus(\"{status}\"),"
        )));
    }
}

/// The patches' keys, topics and order.
#[test]
fn the_patches_are_the_incumbent_ones() {
    for text in [
        "    patchKey: `offer${suffix}:${offerId}`,",
        "        patchKey: `offer-match${suffix}:${offerId}:${sellerAccountId}`,",
        "  const sellerAccountIds = new Set(await loadInterestedSellerAccountIds(db, offer.product_id));
  if (offer.accepted_seller_account_id) {
    sellerAccountIds.add(offer.accepted_seller_account_id);
  }
  const offerMatchesBySellerAccountId = await listOfferMatchesForSellers(db, offerId, [...sellerAccountIds]);",
        "        patch: createMarketplaceOfferMatchPatch([topic], offerId, offerMatch ?? null),",
        "        selected_options: Array.isArray(row.selected_options) ? row.selected_options : [],",
    ] {
        assert!(INCUMBENT.contains(text), "{text}");
    }
    let patches = include_str!("../../../../../support/realtime-support/projection-patches.ts");
    for text in [
        "        entity: \"marketplace.offer\",
        id: offer.offer_id,
        value: submittedOfferResponse(offer),",
        "            op: \"upsert\",
            entity: \"marketplace.offerMatch\",
            id: offerMatch.offer_id,
            value: omitPrivateOfferResponseFields(offerMatch),",
        "            op: \"remove\",
            entity: \"marketplace.offerMatch\",
            id: offerId,",
    ] {
        assert!(patches.contains(text), "{text}");
    }
    let topics = include_str!("../../../../../support/realtime-support/topics.ts");
    for text in [
        "  accountOffers: (accountId: string) => `account:${accountId}:offers`,",
        "  accountOfferMatches: (accountId: string) => `account:${accountId}:offer-matches`,",
    ] {
        assert!(topics.contains(text), "{text}");
    }
    assert_eq!(offers_topic("acc_1"), "account:acc_1:offers");
    assert_eq!(matches_topic("acc_1"), "account:acc_1:offer-matches");
}

/// The allowlist, and the public offer columns this port reads for `offer.*`:
/// each column of the page that the allowlist names and no other.
#[test]
fn the_public_fields_and_columns_are_the_incumbent_ones() {
    let from = SHAPE.find("const publicOfferFields = [\n").unwrap();
    let block = &SHAPE[from..from + SHAPE[from..].find("\n] as const;").unwrap()];
    let fields: Vec<&str> = block
        .lines()
        .skip(1)
        .map(|line| line.trim().trim_matches([',', '"']))
        .collect();
    assert_eq!(fields, PUBLIC_FIELDS);

    let from = SCHEMA
        .find("CREATE TABLE IF NOT EXISTS marketplace_offer_pages (\n")
        .unwrap();
    let block = &SCHEMA[from..from + SCHEMA[from..].find("\n);").unwrap()];
    let stored: Vec<&str> = block
        .lines()
        .skip(1)
        .filter_map(|line| line.split_whitespace().next())
        .collect();
    let expected: Vec<String> = PUBLIC_FIELDS
        .iter()
        .filter(|field| stored.contains(*field))
        .map(|field| match *field {
            "price_amount" => "offer.price_amount::text AS price_amount".to_owned(),
            field => format!("offer.{field}"),
        })
        .collect();
    for sql in [OFFER_SQL, MATCHES_SQL] {
        assert_eq!(offer_columns(sql), format!("{},", expected.join(", ")));
    }
    // A column added by a migration outside the table statement would be
    // missed above; every one named today is in it.
    for line in SCHEMA.lines().filter(|l| l.contains("ADD COLUMN")) {
        let column = line.split_whitespace().nth(5).unwrap();
        assert!(SCHEMA.contains(&format!("\n  {column} ")), "{column}");
    }
}

/// What `mapOfferMatchRow` keeps and drops for each source, as its text.
#[test]
fn the_match_shapes_are_the_incumbent_ones() {
    let from = QUERIES.find("function mapOfferMatchRow(").unwrap();
    let to = QUERIES.find("export const submittedOfferStatuses").unwrap();
    let mapping = &QUERIES[from..to];
    let (inventory, listing) = mapping
        .split_once("function mapListingOfferMatchRow(")
        .unwrap();
    let dropped = |text: &str| -> Vec<String> {
        text.lines()
            .filter_map(|line| line.trim().strip_suffix(','))
            .filter_map(|line| line.split_once(": _"))
            .map(|(column, _)| column.to_owned())
            .filter(|column| column != "fill_source")
            .collect()
    };
    assert_eq!(dropped(inventory), LISTING_ONLY);
    assert_eq!(dropped(listing), INVENTORY_ONLY);
    for text in [
        "    managed_status: row.managed_status ?? null,",
        "    can_fulfill:
      row.managed_status == null &&
      (row.seller_listing_availability_status ?? \"available\") === \"available\" &&
      offer.status === \"submitted\" &&
      row.seller_available_quantity >= offer.quantity_requested,",
    ] {
        assert!(listing.contains(text), "{text}");
    }
    assert!(inventory.contains("    can_fulfill: false,"));
}

#[test]
fn a_status_change_binds_its_status_and_patches() {
    for (kind, status) in [
        ("paused", "paused"),
        ("resumed", "submitted"),
        ("withdrawn", "withdrawn"),
    ] {
        assert_eq!(
            planned(kind, json!({"offerId": "ofr_1"})),
            Plan {
                statements: vec![Statement {
                    sql: STATUS_SQL,
                    values: vec![s("ofr_1"), s(status), s("4"), s(AT)],
                }],
                patched: s("ofr_1"),
            },
            "{kind}"
        );
    }
}

#[test]
fn a_managed_or_policy_fact_moves_the_version_without_a_patch() {
    for (kind, sql) in [
        ("managed-evaluated", EVALUATED_SQL),
        ("buyer-policy-bound", POLICY_BOUND_SQL),
    ] {
        assert_eq!(
            planned(kind, json!({"offerId": "ofr_1"})),
            Plan {
                statements: vec![Statement {
                    sql,
                    values: vec![s("ofr_1"), s("4")],
                }],
                patched: None,
            }
        );
    }
}

fn submitted() -> Value {
    json!({
        "offerId": "ofr_1",
        "buyerAccountId": "acc_b",
        "catalogItemId": "cat_1",
        "productId": "cat_1::d1:o1",
        "itemTitle": "Item",
        "itemSubtitle": null,
        "selectedOptions": [{"dimensionId": "d1", "optionId": "o1"}],
        "productSummary": "NM",
        "shippingDestinationSnapshot": {"city": "Austin"},
        "priceAmount": "5.00",
        "priceCurrencyCode": "USD",
        "quantityRequested": 2,
    })
}

#[test]
fn a_submission_binds_the_offer() {
    let values = |payload| planned("submitted", payload).statements.remove(0).values;
    assert_eq!(
        planned("submitted", submitted()),
        Plan {
            statements: vec![Statement {
                sql: SUBMITTED_SQL,
                values: vec![
                    s("ofr_1"),
                    s("acc_b"),
                    s("cat_1"),
                    s("cat_1::d1:o1"),
                    s("Item"),
                    None,
                    s(r#"[{"dimensionId":"d1","optionId":"o1"}]"#),
                    s("NM"),
                    s(r#"{"city":"Austin"}"#),
                    s("5.00"),
                    s("USD"),
                    s("4"),
                    s("2"),
                    s(AT),
                ],
            }],
            patched: s("ofr_1"),
        }
    );
    // Options that are not an array are none; a missing destination binds
    // NULL and a null one the JSON null.
    for options in [json!(null), json!({"a": 1}), json!("x")] {
        let mut payload = submitted();
        payload["selectedOptions"] = options;
        assert_eq!(values(payload)[6], s("[]"));
    }
    let mut payload = submitted();
    payload["shippingDestinationSnapshot"] = Value::Null;
    assert_eq!(values(payload)[8], s("null"));
    let mut payload = submitted();
    object_remove(&mut payload, "shippingDestinationSnapshot");
    assert_eq!(values(payload)[8], None);
}

fn object_remove(payload: &mut Value, member: &str) {
    payload.as_object_mut().unwrap().remove(member).unwrap();
}

#[test]
fn a_new_price_binds_it() {
    assert_eq!(
        planned(
            "price-updated",
            json!({"offerId": "ofr_1", "priceAmount": 6.5, "priceCurrencyCode": "USD"})
        ),
        Plan {
            statements: vec![Statement {
                sql: PRICE_SQL,
                values: vec![s("ofr_1"), s("6.5"), s("USD"), s("4"), s(AT)],
            }],
            patched: s("ofr_1"),
        }
    );
}

#[test]
fn an_acceptance_binds_its_evidence_hash_or_throws_without_a_snapshot() {
    let accepted = |snapshot: Option<Value>| {
        let mut payload = json!({
            "offerId": "ofr_1",
            "sellerAccountId": "acc_s",
            "listingId": "lst_1",
            "inventoryItemId": "inv_1",
            "listingEvidencePolicyHash": "policy",
            "priceAmount": "5.00",
            "acceptedAt": "2026-12-02T00:00:00.000Z",
        });
        if let Some(snapshot) = snapshot {
            payload["listingEvidenceSnapshot"] = snapshot;
        }
        plan(&fact("accepted", payload))
    };
    assert_eq!(
        accepted(Some(json!({"snapshotHash": "hash"}))),
        Ok(Some(Plan {
            statements: vec![Statement {
                sql: ACCEPTED_SQL,
                values: vec![
                    s("ofr_1"),
                    s("acc_s"),
                    s("lst_1"),
                    s("inv_1"),
                    s("policy"),
                    s("hash"),
                    s("5.00"),
                    None,
                    s("4"),
                    s("2026-12-02T00:00:00.000Z"),
                ],
            }],
            patched: s("ofr_1"),
        }))
    );
    for hashless in [json!({}), json!("text"), json!([1]), json!(false)] {
        let plan = accepted(Some(hashless)).unwrap().unwrap();
        assert_eq!(plan.statements[0].values[5], None);
    }
    for missing in [None, Some(Value::Null)] {
        assert_eq!(accepted(missing), Err(Stop::Throw));
    }
    assert_eq!(
        accepted(Some(json!({"snapshotHash": []}))),
        Err(Stop::Coercion("snapshotHash"))
    );
}

#[test]
fn a_decline_carries_the_price_only_while_cooling() {
    let declined = |until: Option<Value>| {
        let mut payload = json!({
            "sellerAccountId": "acc_s",
            "buyerAccountId": "acc_b",
            "listingId": "lst_1",
            "productId": "cat_1::",
            "offerId": "ofr_1",
            "offerPriceAmount": "1.00",
            "offerPriceCurrencyCode": "USD",
            "listingPriceAmount": "9.00",
            "listingPriceCurrencyCode": "EUR",
            "declinedAt": AT,
            "lowballDeclineCount": 3,
        });
        if let Some(until) = until {
            payload["lowballCooldownUntil"] = until;
        }
        planned("match-declined", payload)
    };
    let until = "2026-12-08T00:00:00.000Z";
    let plan = declined(Some(json!(until)));
    assert_eq!(plan.patched, s("ofr_1"));
    assert_eq!(
        plan.statements,
        [
            Statement {
                sql: DECLINE_SQL,
                values: vec![
                    s("acc_s"),
                    s("acc_b"),
                    s("lst_1"),
                    s("cat_1::"),
                    s("ofr_1"),
                    s("1.00"),
                    s("USD"),
                    s("9.00"),
                    s("EUR"),
                    s(AT),
                    s(until),
                ],
            },
            Statement {
                sql: DECLINED_SQL,
                values: vec![
                    s("acc_s"),
                    s("acc_b"),
                    s("lst_1"),
                    s("cat_1::"),
                    s("3"),
                    s("1.00"),
                    s("USD"),
                    s(until),
                    s(AT),
                ],
            },
        ]
    );
    // JavaScript's truthiness: a missing, null, empty, zero or false time is
    // not a cooldown, though each still binds its own text.
    for (falsy, bound) in [
        (None, None),
        (Some(Value::Null), None),
        (Some(json!("")), s("")),
        (Some(json!(0)), s("0")),
        (Some(json!(false)), s("false")),
    ] {
        let values = &declined(falsy).statements[1].values;
        assert_eq!(values[5..8], [None, None, bound]);
    }
}

#[test]
fn a_mute_patches_only_for_an_offer() {
    let muted = |offer: Option<Value>| {
        let mut payload = json!({
            "sellerAccountId": "acc_s",
            "buyerAccountId": "acc_b",
            "listingId": "lst_1",
            "productId": "cat_1::",
            "mutedAt": AT,
        });
        if let Some(offer) = offer {
            payload["offerId"] = offer;
        }
        plan(&fact("buyer-muted", payload))
    };
    let expected = |patched| {
        Ok(Some(Plan {
            statements: vec![Statement {
                sql: MUTED_SQL,
                values: vec![s("acc_s"), s("acc_b"), s("lst_1"), s("cat_1::"), s(AT)],
            }],
            patched,
        }))
    };
    assert_eq!(muted(Some(json!("ofr_1"))), expected(s("ofr_1")));
    for falsy in [
        None,
        Some(Value::Null),
        Some(json!("")),
        Some(json!(0)),
        Some(json!(false)),
    ] {
        assert_eq!(muted(falsy), expected(None));
    }
    for truthy in [json!(5), json!(true), json!([]), json!({})] {
        assert_eq!(muted(Some(truthy)), Err(Stop::Coercion("offerId")));
    }
    assert_eq!(
        planned(
            "buyer-unmuted",
            json!({"sellerAccountId": "acc_s", "buyerAccountId": "acc_b", "listingId": "lst_1", "unmutedAt": AT})
        ),
        Plan {
            statements: vec![Statement {
                sql: UNMUTED_SQL,
                values: vec![s("acc_s"), s("acc_b"), s("lst_1"), s(AT)],
            }],
            patched: None,
        }
    );
}

/// Every statement has as many placeholders as binds.
#[test]
fn the_binds_fill_the_placeholders() {
    for kind in EVENT_TYPES {
        let kind = kind.strip_prefix("marketplace.offer.").unwrap();
        for statement in planned(kind, json!({"listingEvidenceSnapshot": {}})).statements {
            let highest = (1..=99)
                .rev()
                .find(|n| statement.sql.contains(&format!("${n}")))
                .unwrap();
            assert_eq!(statement.values.len(), highest, "{kind}");
        }
    }
}

#[test]
fn other_types_are_passed_over() {
    for kind in ["work-requested", "unhandled"] {
        assert_eq!(plan(&fact(kind, json!(3))), Ok(None));
    }
}

/// A payload that is not an object, array or object binds, and an offer id
/// that would name a patch without being a string stall.
#[test]
fn unported_shapes_stop() {
    for payload in [json!(null), json!([1]), json!("x"), json!(1)] {
        for kind in EVENT_TYPES {
            let kind = kind.strip_prefix("marketplace.offer.").unwrap();
            assert_eq!(plan(&fact(kind, payload.clone())), Err(Stop::Data));
        }
    }
    for (kind, member) in [
        ("paused", "offerId"),
        ("managed-evaluated", "offerId"),
        ("submitted", "itemTitle"),
        ("price-updated", "priceAmount"),
        ("accepted", "sellerAccountId"),
        ("match-declined", "declinedAt"),
        ("buyer-muted", "mutedAt"),
        ("buyer-unmuted", "unmutedAt"),
    ] {
        for value in [json!([]), json!({"a": 1})] {
            let mut payload = json!({"listingEvidenceSnapshot": {}});
            payload[member] = value;
            assert_eq!(plan(&fact(kind, payload)), Err(Stop::Coercion(member)));
        }
    }
    for id in [json!(5), json!(0), json!(false)] {
        assert_eq!(
            plan(&fact("withdrawn", json!({"offerId": id}))),
            Err(Stop::Coercion("offerId"))
        );
    }
}

fn page() -> Map<String, Value> {
    object(json!({
        "offer_id": "ofr_1",
        "buyer_account_id": "acc_b",
        "selected_options": [{"dimensionId": "d1", "optionId": "o1", "label": "private"}],
        "price_amount": "5.00",
        "quantity_requested": 2,
        "status": "submitted",
        "accepted_listing_id": null,
        "listing_evidence_policy_hash": null,
        "listing_evidence_snapshot_hash": null,
    }))
}

#[test]
fn a_submitted_offer_keeps_public_members_and_the_buyers_standing() {
    let mut row = page();
    row.insert("offers_away".into(), json!(true));
    row.insert(
        "shipping_destination_snapshot".into(),
        json!({"line1": "1 Main"}),
    );
    let value = submitted_offer(row).unwrap();
    assert!(!value.contains_key("shipping_destination_snapshot"));
    assert_eq!(value["offers_away"], json!(true));
    assert_eq!(
        value["selected_options"],
        json!([{"dimensionId": "d1", "optionId": "o1"}])
    );
    assert!(!value.contains_key("can_fulfill"));
}

#[test]
fn selected_options_keep_their_ids_only() {
    let shaped = |options: Value| {
        let mut row = page();
        row.insert("selected_options".into(), options);
        submitted_offer(row).map(|value| value["selected_options"].clone())
    };
    assert_eq!(shaped(json!({"not": "an array"})), Ok(json!([])));
    assert_eq!(shaped(Value::Null), Ok(json!([])));
    assert_eq!(
        shaped(json!([{"dimensionId": null}, {"optionId": 5}, "text", 7, []])),
        Ok(json!([{"dimensionId": null}, {"optionId": 5}, {}, {}, {}]))
    );
    assert_eq!(shaped(json!([{}, null])), Err(Stop::Throw));
}

fn matched(source: &str) -> Map<String, Value> {
    let mut row = page();
    row.extend(object(json!({
        "seller_account_id": "acc_s",
        "buyer_display_name": "Buyer",
        "buyer_average_rating": null,
        "buyer_review_count": 0,
        "listing_id": "lst_1",
        "listing_price_amount": "9.00",
        "listing_price_currency_code": "USD",
        "listing_stream_version": 2,
        "listing_quantity_cap": 3,
        "listing_visible_quantity": 2,
        "seller_available_quantity": 2,
        "offer_price_gap_amount": "4.00",
        "offer_to_listing_price_bps": 5556,
        "seller_listing_availability_status": "available",
        "managed_status": null,
        "fill_source": source,
        "inventory_item_id": null,
        "inventory_available_quantity": null,
    })));
    row
}

#[test]
fn a_listing_match_is_fulfillable_only_when_available_unmanaged_and_in_stock() {
    let value = offer_match(matched("listing")).unwrap();
    assert_eq!(value["can_fulfill"], json!(true));
    assert_eq!(value["managed_status"], Value::Null);
    assert!(!value.contains_key("seller_account_id"));
    for dropped in INVENTORY_ONLY {
        assert!(!value.contains_key(dropped));
    }
    for kept in LISTING_ONLY {
        assert!(value.contains_key(kept), "{kept}");
    }
    for (member, changed) in [
        ("seller_available_quantity", json!(1)),
        ("seller_listing_availability_status", json!("unavailable")),
        ("managed_status", json!("held")),
        ("status", json!("paused")),
    ] {
        let mut row = matched("listing");
        row.insert(member.into(), changed);
        assert_eq!(offer_match(row).unwrap()["can_fulfill"], json!(false));
    }
    let mut row = matched("listing");
    row.insert("managed_status".into(), json!("other"));
    let value = offer_match(row).unwrap();
    assert_eq!(value["managed_status"], json!("unavailable"));
}

#[test]
fn an_inventory_match_names_no_listing_and_cannot_be_accepted() {
    let mut row = matched("inventory");
    row.insert("inventory_item_id".into(), json!("inv_1"));
    row.insert("inventory_available_quantity".into(), json!(9));
    let value = offer_match(row).unwrap();
    assert_eq!(value["can_fulfill"], json!(false));
    assert_eq!(value["inventory_item_id"], json!("inv_1"));
    for dropped in LISTING_ONLY {
        assert!(!value.contains_key(dropped), "{dropped}");
    }
}

#[test]
fn a_match_patch_upserts_or_removes() {
    let topic = matches_topic("acc_s");
    assert_eq!(
        match_patch(&topic, "ofr_1", None),
        json!({
            "kind": "projection.patch",
            "context": "marketplace",
            "projection": PROJECTION,
            "topics": ["account:acc_s:offer-matches"],
            "changes": [{"op": "remove", "entity": "marketplace.offerMatch", "id": "ofr_1"}],
        })
    );
    let value = object(json!({"offer_id": "ofr_1"}));
    assert_eq!(
        match_patch(&topic, "ofr_1", Some(value.clone()))["changes"],
        json!([{"op": "upsert", "entity": "marketplace.offerMatch", "id": "ofr_1", "value": value}])
    );
    assert_eq!(
        submitted_patch(&offers_topic("acc_b"), "ofr_1", value.clone())["changes"],
        json!([{"op": "upsert", "entity": "marketplace.offer", "id": "ofr_1", "value": value}])
    );
}

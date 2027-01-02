use super::*;
use serde_json::json;

pub(crate) const AT: &str = "2026-12-01T00:00:00.000Z";
const GROUPS: [Group; 4] = [
    Group::Catalog,
    Group::Inventory,
    Group::Marketplace,
    Group::State,
];
pub(crate) const FACTS: &str = include_str!("../../facts-projection.ts");

pub(crate) fn fact_on(stream: &str, kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: "2026-11-30T00:00:00.000Z".into(),
        trace_id: None,
    }
}

/// The planned values without the recorded time and version. Every statement binds these two
/// after its others, a listing's prices for each channel and two settings after them.
pub(crate) fn values(
    group: Group,
    stream: &str,
    kind: &str,
    payload: Value,
) -> (&'static str, Vec<Option<String>>) {
    match plan(group, &fact_on(stream, kind, payload)) {
        Ok(planned) => {
            let [Statement { sql, mut values }] = <[Statement; 1]>::try_from(planned).unwrap();
            let after = match sql {
                LISTING_CREATED_SQL | LISTING_PRICE_SQL => 1,
                crate::state::SETTINGS_SQL => 2,
                _ => 0,
            };
            let after = values.split_off(values.len() - after);
            assert_eq!(values.pop(), Some(s("4")));
            assert_eq!(values.pop(), Some(s(AT)));
            values.extend(after);
            (sql, values)
        }
        stop => panic!("{stop:?}"),
    }
}

pub(crate) fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

#[test]
fn the_replays_name_the_incumbent_groups() {
    for group in GROUPS {
        let replay = group.replay();
        assert!(replay.valid());
        let Replay {
            projection,
            source,
            version,
            ..
        } = replay;
        assert_eq!(
            replay.checkpoint,
            format!("{projection}:{source}:v{version}")
        );
        assert_eq!(
            replay.lease,
            format!("projection-group:channels.{projection}")
        );
        assert_eq!(replay.subscription, format!("channels.{projection}"));
        if group != Group::State {
            assert_eq!(*projection, format!("channel-{source}-publication-facts"));
        }
    }
}

/// Each replay is the incumbent subscription as Channels' worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replays_match_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    for group in GROUPS {
        let replay = group.replay();
        let found: Vec<&Value> = contract["runners"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| s["projectionName"] == json!(replay.projection))
            .collect();
        assert_eq!(found.len(), 1);
        let s = found[0];
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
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
        let mut handlers: Vec<&str> = s["handlers"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        handlers.sort_unstable();
        let mut types = replay.event_types.to_vec();
        types.sort_unstable();
        assert_eq!(handlers, types);
    }
}

/// Channels declares each group replay-only over its tables, with no revision
/// of its own, and registers the facts handlers themselves.
#[test]
fn the_context_declares_the_subscriptions_resets_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let named = |list: &str, name: &str| -> Value {
        let found: Vec<&Value> = context[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g["projectionName"] == json!(name))
            .collect();
        assert_eq!(found.len(), 1, "{list} {name}");
        found[0].clone()
    };
    for group in GROUPS {
        let replay = group.replay();
        let declared = named("projectionGroups", replay.projection);
        assert_eq!(declared["resetStrategy"], json!("replay-only"));
        assert_eq!(declared["ownedTables"], json!(group.owned_tables()));
        assert_eq!(declared["sourceContextNames"], json!([replay.source]));
        assert_eq!(declared["requiredDuringBootstrap"], json!(true));
        assert!(declared.get("projectionRevision").is_none());
        assert_eq!(replay.revision, 1);
        let subscription = named("eventSubscriptions", replay.projection);
        // No explicit name: the worker derives it from the target and projection.
        assert!(subscription.get("subscriptionName").is_none());
        assert_eq!(subscription["sourceContextName"], json!(replay.source));
        assert_eq!(subscription["subscriptionVersion"], json!(replay.version));
        assert_eq!(subscription["eventTypes"], json!(replay.event_types));
        assert_eq!(subscription["filterToEventTypes"], json!(true));
        assert!(subscription.get("streamPrefixes").is_none());
        // The handler set takes the subscription's name alone.
        assert_eq!(
            subscription["projectionHandlerSetNames"],
            json!([replay.projection])
        );
    }
    let index = include_str!("../../../../../index.ts");
    for registered in [
        "        \"marketplace.channel-marketplace-publication-facts\": () =>\n          buildChannelMarketplaceFactsProjectionHandlers(services.db),\n",
        "        \"catalog.channel-catalog-publication-facts\": () => buildChannelCatalogFactsProjectionHandlers(services.db),\n",
        "        \"inventory.channel-inventory-publication-facts\": () =>\n          buildChannelInventoryFactsProjectionHandlers(services.db),\n",
        "        \"channels.channel-owned-publication-state\": () => ({\n          ...buildChannelConnectionFactsProjectionHandlers(services.db),\n          ...buildChannelListingStateProjectionHandlers(services.db),\n        }),\n",
    ] {
        assert_eq!(index.matches(registered).count(), 1, "{registered}");
    }
}

/// Every statement is the incumbent's text, followed by its bindings.
#[test]
fn the_statements_and_bindings_are_the_incumbent_text() {
    const LAST: &str = "event.timing.recordedAt,\n      event.streamVersion,\n    ],\n  );\n}\n";
    let block = |names: &str| {
        let lines: Vec<String> = names.split('|').map(|n| format!("      {n},\n")).collect();
        format!("\n    [\n{}      {LAST}", lines.concat())
    };
    let priced = |names: &str| {
        let after = "event.streamVersion,\n      channelPrices(data.channelPrices),\n";
        block(names).replace("event.streamVersion,\n", after)
    };
    let bindings = [
        (
            ITEM_CREATED_SQL,
            "\n        [\n          data.itemId,\n          data.accountId,\n          data.catalogItemId,\n          data.storageLocationId,\n          data.totalQuantity,\n          event.timing.recordedAt,\n          event.streamVersion,\n        ],\n".to_owned(),
        ),
        (
            ITEM_ADJUSTED_SQL,
            "\n        [data.itemId, data.quantityDelta, event.timing.recordedAt, event.streamVersion],\n".to_owned(),
        ),
        (
            HOLD_PLACED_SQL,
            "\n        [data.holdId, data.itemId, data.quantity, event.timing.recordedAt, event.streamVersion],\n".to_owned(),
        ),
        (
            ALLOCATION_SQL,
            block("data.inventoryItemId|data.accountId|data.mode|JSON.stringify(data.partitions)"),
        ),
        (
            LISTING_CREATED_SQL,
            priced("data.listingId|data.accountId|data.inventoryItemId|data.catalogItemId|data.priceAmount|typeof data.priceCurrencyCode === \"string\" ? data.priceCurrencyCode : null|data.quantityCap|JSON.stringify(selectedOptions)|deriveChannelSelectedOptionKey(selectedOptions)|textOrNull(data.itemTitle)|textOrNull(data.itemSubtitle)|textOrNull(data.productSummary)|data.gradedCard && typeof data.gradedCard === \"object\" ? JSON.stringify(data.gradedCard) : null"),
        ),
        (
            LISTING_PRICE_SQL,
            priced("listingId(event)|data.priceAmount|typeof data.priceCurrencyCode === \"string\" ? data.priceCurrencyCode : null"),
        ),
        (
            LISTING_QUANTITY_SQL,
            "\n    [listingId(event), data.quantityCap, event.timing.recordedAt, event.streamVersion],\n".to_owned(),
        ),
        (
            CERTIFICATION_SQL,
            "\n    [listingId(event), certificationNumber, event.timing.recordedAt, event.streamVersion],\n".to_owned(),
        ),
        (
            LISTING_STATUS_SQL,
            "\n    [listingId(event), status, pauseReason, event.timing.recordedAt, event.streamVersion],\n".to_owned(),
        ),
        (
            AVAILABILITY_SQL,
            block("data.accountId|status|status === \"unavailable\" ? textOrNull(data.reasonCategory) : null|status === \"unavailable\" ? textOrNull(data.availableAgainAt) : null"),
        ),
        (
            CATEGORY_SQL,
            "\n    [catalogItemId(event), data.categoryId, assigned, event.timing.recordedAt, event.streamVersion],\n".to_owned(),
        ),
        (
            CATEGORY_FACT_SQL,
            "\n    [\n      categoryId,\n      typeof gameName === \"string\" ? gameName : null,\n      event.timing.recordedAt,\n      event.streamVersion,\n      hasMarketplaceFacts,\n    ],\n  );\n}\n".to_owned(),
        ),
        (
            PRODUCT_REFERENCE_SQL,
            block("data.providerKey|data.externalKey|catalogItemId(event)|JSON.stringify(selectedOptions)|deriveChannelSelectedOptionKey(selectedOptions)|linkState"),
        ),
        (
            CATALOG_REFERENCE_SQL,
            "\n    [data.providerKey, data.externalKey, catalogItemId(event), linkState, event.timing.recordedAt, event.streamVersion],\n".to_owned(),
        ),
        (
            HOLD_STATUS_SQL,
            "\n    [data.holdId, status, event.timing.recordedAt, event.streamVersion],\n".to_owned(),
        ),
    ];
    for (sql, bound) in &bindings {
        assert_eq!(
            FACTS.matches(&format!("`{sql}`,{bound}")).count(),
            1,
            "{sql}{bound}"
        );
    }
    // The other two queries write the connections of the state group.
    assert_eq!(FACTS.matches("db.query(").count(), bindings.len() + 2);
}

/// The incumbent's dispatch, checks and helpers, and the option key they share.
#[test]
fn the_dispatch_and_helpers_are_the_incumbent_text() {
    for pinned in [
        "    \"catalog.category.created\": async (event) => projectCategoryFact(db, event, true),\n    \"catalog.category.revised\": async (event) => projectCategoryFact(db, event, false),\n",
        "const CATALOG_CATEGORY_STREAM_PREFIX = \"catalog.category-\";\n",
        "  const categoryId = created\n    ? String(record(event.data).categoryId)\n    : extractIdFromStreamId(event.streamId, CATALOG_CATEGORY_STREAM_PREFIX);\n  const data = record(event.data);\n  const hasMarketplaceFacts = Object.prototype.hasOwnProperty.call(data, \"marketplaceFacts\");\n  const facts = data.marketplaceFacts;\n  const ebay =\n    facts && typeof facts === \"object\" && !Array.isArray(facts) ? (facts as Record<string, unknown>).ebay : null;\n  const gameName =\n    ebay && typeof ebay === \"object\" && !Array.isArray(ebay) ? (ebay as Record<string, unknown>).gameName : null;\n",
        "    \"marketplace.listing.created\": async (event) => projectListingCreated(db, event),\n    \"marketplace.listing.price-updated\": async (event) => projectListingPrice(db, event),\n    \"marketplace.listing.quantity-cap-updated\": async (event) => projectListingQuantity(db, event),\n    \"marketplace.listing.certification-number-set\": async (event) => projectListingCertificationNumber(db, event),\n    \"marketplace.listing.published\": async (event) => projectListingStatus(db, event, \"active\", null),\n    \"marketplace.listing.paused\": async (event) =>\n      projectListingStatus(db, event, \"paused\", textOrNull(record(event.data).reason)),\n    \"marketplace.listing.auto-unlisted\": async (event) => projectListingStatus(db, event, \"auto-unlisted\", null),\n    // Removed by an operator rather than by reports: channels treat both as taken down.\n    \"marketplace.listing.operator-unlisted\": async (event) => projectListingStatus(db, event, \"auto-unlisted\", null),\n    \"marketplace.listing.withdrawn\": async (event) => projectListingStatus(db, event, \"withdrawn\", null),\n    \"marketplace.seller-listing-availability.disabled\": async (event) => projectAvailability(db, event, \"unavailable\"),\n    \"marketplace.seller-listing-availability.enabled\": async (event) => projectAvailability(db, event, \"available\"),\n  };\n",
        "    \"catalog.catalog-item.category-assigned\": async (event) => projectCategory(db, event, true),\n    \"catalog.catalog-item.category-removed\": async (event) => projectCategory(db, event, false),\n    \"catalog.catalog-item.external-product-reference-linked\": async (event) =>\n      projectProductReference(db, event, \"linked\"),\n    \"catalog.catalog-item.external-product-reference-unlinked\": async (event) =>\n      projectProductReference(db, event, \"unlinked\"),\n    \"catalog.catalog-item.external-catalog-item-reference-linked\": async (event) =>\n      projectCatalogReference(db, event, \"linked\"),\n    \"catalog.catalog-item.external-catalog-item-reference-unlinked\": async (event) =>\n      projectCatalogReference(db, event, \"unlinked\"),\n  };\n",
        "    \"inventory.channel-stock-allocation.set\": async (event) => projectChannelInventoryAllocationFact(db, event),\n    \"inventory.item.created\": async (event) => {\n",
        "    \"inventory.hold.converted\": async (event) => projectHoldStatus(db, event, \"active\"),\n    \"inventory.hold.extended\": async (event) => projectHoldStatus(db, event, \"active\"),\n    \"inventory.hold.released\": async (event) => projectHoldStatus(db, event, \"released\"),\n    \"inventory.hold.expired\": async (event) => projectHoldStatus(db, event, \"expired\"),\n    \"inventory.hold.consumed\": async (event) => projectHoldStatus(db, event, \"consumed\"),\n  };\n",
        "  const { certificationNumber } = event.data;\n  if (typeof certificationNumber !== \"string\" || !certificationNumber) {\n    throw new Error(\"Invalid Listing certification number event.\");\n  }\n",
        "  const selectedOptions = linkState === \"linked\" ? selections(data.selectedOptions) : [];\n",
        "  const selectedOptions = selections(data.selectedOptions);\n",
        "  return event.streamId.replace(\"marketplace.listing-\", \"\");\n",
        "  return extractIdFromStreamId(event.streamId, CATALOG_ITEM_STREAM_PREFIX);\n",
        "export const CATALOG_ITEM_STREAM_PREFIX = \"catalog.item-\";\n",
        "  return typeof value === \"string\" ? value : null;\n",
        "  if (value === undefined || value === null) return null;\n  const { tcgplayer, ebay } = record(value);\n  const readable = (amount: unknown) =>\n    typeof amount === \"string\" && /^(?!0\\.00$)(0|[1-9][0-9]{0,9})\\.[0-9]{2}$/.test(amount);\n  return JSON.stringify({ ...(readable(tcgplayer) && { tcgplayer }), ...(readable(ebay) && { ebay }) });\n",
        "  if (!Array.isArray(value)) return [];\n  return value.flatMap((entry) => {\n    const data = record(entry);\n    return typeof data.dimensionId === \"string\" && typeof data.optionId === \"string\"\n      ? [{ dimensionId: data.dimensionId, optionId: data.optionId }]\n      : [];\n  });\n",
    ] {
        assert_eq!(FACTS.matches(pinned).count(), 1, "{pinned}");
    }
    let canonical = include_str!("../../../domain/canonical.ts");
    assert_eq!(
        canonical
            .matches("  return selectedOptions\n    .map(({ dimensionId, optionId }) => ({ dimensionId: dimensionId.trim(), optionId: optionId.trim() }))\n    .filter(({ dimensionId, optionId }) => dimensionId.length > 0 && optionId.length > 0)\n    .sort(\n      (left, right) =>\n        compareUnicodeScalars(left.dimensionId, right.dimensionId) ||\n        compareUnicodeScalars(left.optionId, right.optionId),\n    )\n    .map(({ dimensionId, optionId }) => `${dimensionId}:${optionId}`)\n    .join(\"|\");\n")
            .count(),
        1
    );
}

#[test]
fn a_catalog_fact_binds_its_item_and_reference() {
    let on = |kind: &str, payload| {
        values(
            Group::Catalog,
            "catalog.item-cat_1",
            &format!("catalog.catalog-item.{kind}"),
            payload,
        )
    };
    for (kind, assigned) in [("category-assigned", "true"), ("category-removed", "false")] {
        assert_eq!(
            on(kind, json!({"categoryId": "singles"})),
            (CATEGORY_SQL, vec![s("cat_1"), s("singles"), s(assigned)])
        );
    }
    let options = json!([
        {"optionId": " foil\u{a0}", "dimensionId": "\u{feff}finish", "extra": 1},
        {"dimensionId": "\u{1f600}", "optionId": "z"},
        {"dimensionId": "\u{ff61}", "optionId": "y"},
        {"dimensionId": " ", "optionId": "blank"},
        {"dimensionId": 7, "optionId": "number"},
        "text", 3, true, ["array"], {}
    ]);
    let stored = "[{\"dimensionId\":\"\u{feff}finish\",\"optionId\":\" foil\u{a0}\"},{\"dimensionId\":\"\u{1f600}\",\"optionId\":\"z\"},{\"dimensionId\":\"\u{ff61}\",\"optionId\":\"y\"},{\"dimensionId\":\" \",\"optionId\":\"blank\"}]";
    let payload = json!({"providerKey": "p", "externalKey": 5, "selectedOptions": options});
    assert_eq!(
        on("external-product-reference-linked", payload.clone()),
        (
            PRODUCT_REFERENCE_SQL,
            vec![
                s("p"),
                s("5"),
                s("cat_1"),
                s(stored),
                s("finish:foil|\u{ff61}:y|\u{1f600}:z"),
                s("linked")
            ]
        )
    );
    // An unlink reads no options, so not even a null entry throws.
    assert_eq!(
        on(
            "external-product-reference-unlinked",
            json!({"providerKey": "p", "externalKey": "e", "selectedOptions": [null]})
        ),
        (
            PRODUCT_REFERENCE_SQL,
            vec![s("p"), s("e"), s("cat_1"), s("[]"), s(""), s("unlinked")]
        )
    );
    for (kind, state) in [
        ("external-catalog-item-reference-linked", "linked"),
        ("external-catalog-item-reference-unlinked", "unlinked"),
    ] {
        assert_eq!(
            on(kind, json!({"providerKey": "p"})),
            (
                CATALOG_REFERENCE_SQL,
                vec![s("p"), None, s("cat_1"), s(state)]
            )
        );
    }
}

#[test]
fn a_category_fact_binds_the_name_ebay_has_for_its_game() {
    let on = |stream: &str, kind: &str, payload| {
        let planned = plan(Group::Catalog, &fact_on(stream, kind, payload));
        planned.map(|planned| {
            let [Statement { sql, values }] = <[Statement; 1]>::try_from(planned).unwrap();
            assert_eq!(sql, CATEGORY_FACT_SQL);
            assert_eq!(values[2..4], [s(AT), s("4")]);
            [values[0].clone(), values[1].clone(), values[4].clone()]
        })
    };
    let created = |payload| {
        on(
            "catalog.category-ctg_1",
            "catalog.category.created",
            payload,
        )
    };
    let revised = |payload| {
        on(
            "catalog.category-ctg_1",
            "catalog.category.revised",
            payload,
        )
    };
    for (facts, game) in [
        (json!({"ebay": {"gameName": " Lorcana "}}), s(" Lorcana ")),
        (json!({"ebay": {"gameName": ""}}), s("")),
        (json!({"ebay": {"gameName": 7}}), None),
        (json!({"ebay": {}}), None),
        (json!({"ebay": ["gameName"]}), None),
        (json!({"ebay": null}), None),
        (json!({}), None),
        (json!([{"ebay": {"gameName": "Lorcana"}}]), None),
        (json!("ebay"), None),
        (Value::Null, None),
    ] {
        let payload = json!({"categoryId": "ctg_2", "marketplaceFacts": facts});
        let bound = |id: &str| Ok([s(id), game.clone(), s("true")]);
        assert_eq!(created(payload.clone()), bound("ctg_2"));
        assert_eq!(revised(payload), bound("ctg_1"));
    }
    // A fact that says nothing of marketplaces leaves the name there is.
    for (payload, id) in [
        (json!({"categoryId": 7}), "7"),
        (json!({"categoryId": null}), "null"),
        (json!({}), "undefined"),
    ] {
        assert_eq!(created(payload.clone()), Ok([s(id), None, s("false")]));
        assert_eq!(revised(payload), Ok([s("ctg_1"), None, s("false")]));
    }
    let elsewhere = |kind| on("catalog.item-ctg_1", kind, json!({"categoryId": "ctg_2"}));
    assert!(elsewhere("catalog.category.created").is_ok());
    assert_eq!(elsewhere("catalog.category.revised"), Err(Stop::Poison));
    let array = json!({"categoryId": ["ctg_2"]});
    assert_eq!(created(array), Err(Stop::Coercion("categoryId")));
}

#[test]
fn an_inventory_fact_binds_its_members() {
    let on = |kind: &str, payload| {
        values(
            Group::Inventory,
            "any-stream",
            &format!("inventory.{kind}"),
            payload,
        )
    };
    assert_eq!(
        on(
            "item.created",
            json!({"itemId": "i", "accountId": "a", "catalogItemId": "c", "storageLocationId": null, "totalQuantity": 5})
        ),
        (ITEM_CREATED_SQL, vec![s("i"), s("a"), s("c"), None, s("5")])
    );
    assert_eq!(
        on(
            "item.adjusted",
            json!({"itemId": "i", "quantityDelta": -2.0})
        ),
        (ITEM_ADJUSTED_SQL, vec![s("i"), s("-2")])
    );
    assert_eq!(
        on(
            "hold.placed",
            json!({"holdId": "h", "itemId": "i", "quantity": "3"})
        ),
        (HOLD_PLACED_SQL, vec![s("h"), s("i"), s("3")])
    );
    for (kind, status) in [
        ("converted", "active"),
        ("extended", "active"),
        ("released", "released"),
        ("expired", "expired"),
        ("consumed", "consumed"),
    ] {
        assert_eq!(
            on(&format!("hold.{kind}"), json!({"holdId": "h"})),
            (HOLD_STATUS_SQL, vec![s("h"), s(status)])
        );
    }
    // Members bind in key order; the column is jsonb, which keeps its own.
    for (partitions, bound) in [
        (
            json!({"partitions": [{"b": 1e21, "a": null}]}),
            s(r#"[{"a":null,"b":1e+21}]"#),
        ),
        (json!({"partitions": null}), s("null")),
        (json!({}), None),
    ] {
        let mut payload = json!({"inventoryItemId": "i", "accountId": "a", "mode": "shared-pool"});
        payload
            .as_object_mut()
            .unwrap()
            .extend(partitions.as_object().unwrap().clone());
        let (sql, values) = on("channel-stock-allocation.set", payload);
        assert_eq!(sql, ALLOCATION_SQL);
        assert_eq!(values[..3], [s("i"), s("a"), s("shared-pool")]);
        assert_eq!(values[3], bound);
    }
}

#[test]
fn a_marketplace_fact_binds_its_listing_and_seller() {
    let on = |kind: &str, payload| {
        values(
            Group::Marketplace,
            "marketplace.listing-lst_1",
            &format!("marketplace.{kind}"),
            payload,
        )
    };
    let created = json!({
        "listingId": "l", "accountId": "a", "inventoryItemId": "i", "catalogItemId": "c",
        "priceAmount": 4.5, "priceCurrencyCode": "USD", "quantityCap": 3,
        "selectedOptions": [{"dimensionId": "d", "optionId": "o"}],
        "itemTitle": "t", "itemSubtitle": 5, "gradedCard": {"grade": "10"}
    });
    assert_eq!(
        on("listing.created", created),
        (
            LISTING_CREATED_SQL,
            vec![
                s("l"),
                s("a"),
                s("i"),
                s("c"),
                s("4.5"),
                s("USD"),
                s("3"),
                s(r#"[{"dimensionId":"d","optionId":"o"}]"#),
                s("d:o"),
                s("t"),
                None,
                None,
                s(r#"{"grade":"10"}"#),
                None,
            ]
        )
    );
    for (card, bound) in [
        (json!([]), s("[]")),
        (json!("PSA"), None),
        (json!(1), None),
        (json!(true), None),
        (Value::Null, None),
    ] {
        assert_eq!(
            on("listing.created", json!({"gradedCard": card})).1[12],
            bound
        );
    }
    assert_eq!(
        on(
            "listing.price-updated",
            json!({"priceAmount": "5.25", "priceCurrencyCode": 7})
        ),
        (LISTING_PRICE_SQL, vec![s("lst_1"), s("5.25"), None, None])
    );
    // What a listing names for each channel, and nothing of it that is no amount.
    for (named, kept) in [
        (
            json!({"reference": "ebay", "tcgplayer": "5.00", "ebay": "9999999999.99"}),
            Some(json!({"tcgplayer": "5.00", "ebay": "9999999999.99"})),
        ),
        (json!({"ebay": "0.01"}), Some(json!({"ebay": "0.01"}))),
        (
            json!({"tcgplayer": 5, "ebay": "10.00"}),
            Some(json!({"ebay": "10.00"})),
        ),
        (json!({}), Some(json!({}))),
        (json!(["5.00"]), Some(json!({}))),
        (json!("5.00"), Some(json!({}))),
        (json!(false), Some(json!({}))),
        (Value::Null, None),
    ] {
        for kind in ["listing.created", "listing.price-updated"] {
            let (_, values) = on(kind, json!({"channelPrices": named}));
            let bound = values.last().unwrap().as_deref();
            assert_eq!(bound.map(|text| serde_json::from_str(text).unwrap()), kept);
        }
    }
    for odd in [
        "",
        "5",
        "5.0",
        "5.000",
        ".50",
        "0.00",
        "00.50",
        "05.00",
        "-5.00",
        "5,00",
        "5.00\n",
        " 5.00",
        "1e3.00",
        "5.0\u{661}",
        "10000000000.00",
    ] {
        let named = json!({"channelPrices": {"ebay": odd}});
        let (_, values) = on("listing.price-updated", named);
        assert_eq!(values.last(), Some(&s("{}")), "{odd:?}");
    }
    assert_eq!(
        on("listing.quantity-cap-updated", json!({"quantityCap": 8})),
        (LISTING_QUANTITY_SQL, vec![s("lst_1"), s("8")])
    );
    assert_eq!(
        on(
            "listing.certification-number-set",
            json!({"certificationNumber": "123"})
        ),
        (CERTIFICATION_SQL, vec![s("lst_1"), s("123")])
    );
    for (kind, status, reason) in [
        ("published", "active", None),
        ("paused", "paused", s("away")),
        ("auto-unlisted", "auto-unlisted", None),
        ("operator-unlisted", "auto-unlisted", None),
        ("withdrawn", "withdrawn", None),
    ] {
        assert_eq!(
            on(&format!("listing.{kind}"), json!({"reason": "away"})),
            (LISTING_STATUS_SQL, vec![s("lst_1"), s(status), reason])
        );
    }
    let away = json!({"accountId": "a", "reasonCategory": "vacation", "availableAgainAt": AT});
    assert_eq!(
        on("seller-listing-availability.disabled", away.clone()),
        (
            AVAILABILITY_SQL,
            vec![s("a"), s("unavailable"), s("vacation"), s(AT)]
        )
    );
    assert_eq!(
        on("seller-listing-availability.enabled", away),
        (AVAILABILITY_SQL, vec![s("a"), s("available"), None, None])
    );
    // `replace` drops the first occurrence of the prefix, wherever it is.
    for (stream, id) in [
        ("other.marketplace.listing-l", "other.l"),
        (
            "marketplace.listing-marketplace.listing-l",
            "marketplace.listing-l",
        ),
        ("other", "other"),
    ] {
        let (_, bound) = values(
            Group::Marketplace,
            stream,
            "marketplace.listing.published",
            json!({}),
        );
        assert_eq!(bound[0], s(id));
    }
}

#[test]
fn the_incumbents_throws_quarantine() {
    let linked = "catalog.catalog-item.external-product-reference-linked";
    for (stream, kind, payload) in [
        (
            "catalog.product-p",
            "catalog.catalog-item.category-assigned",
            json!({"categoryId": "c"}),
        ),
        (
            "catalog.product-p",
            "catalog.catalog-item.external-catalog-item-reference-linked",
            json!({}),
        ),
        (
            "catalog.item-c",
            linked,
            json!({"selectedOptions": [{}, null]}),
        ),
    ] {
        assert_eq!(
            plan(Group::Catalog, &fact_on(stream, kind, payload)),
            Err(Stop::Poison)
        );
    }
    for (kind, payload) in [
        (
            "marketplace.listing.certification-number-set",
            json!({"certificationNumber": ""}),
        ),
        (
            "marketplace.listing.certification-number-set",
            json!({"certificationNumber": 5}),
        ),
        ("marketplace.listing.certification-number-set", json!({})),
        (
            "marketplace.listing.created",
            json!({"selectedOptions": [null]}),
        ),
    ] {
        assert_eq!(
            plan(
                Group::Marketplace,
                &fact_on("marketplace.listing-l", kind, payload)
            ),
            Err(Stop::Poison)
        );
    }
}

#[test]
fn an_uncoerced_scalar_or_a_non_object_payload_stalls() {
    for (group, stream, kind, member) in [
        (
            Group::Catalog,
            "catalog.item-c",
            "catalog.catalog-item.category-assigned",
            "categoryId",
        ),
        (Group::Inventory, "i", "inventory.item.created", "accountId"),
        (Group::Inventory, "i", "inventory.hold.released", "holdId"),
        (
            Group::Marketplace,
            "marketplace.listing-l",
            "marketplace.listing.price-updated",
            "priceAmount",
        ),
        (
            Group::Marketplace,
            "m",
            "marketplace.seller-listing-availability.enabled",
            "accountId",
        ),
    ] {
        for value in [json!([]), json!({"a": 1})] {
            assert_eq!(
                plan(group, &fact_on(stream, kind, json!({member: value}))),
                Err(Stop::Coercion(member))
            );
        }
        for payload in [Value::Null, json!("x"), json!([1]), json!(3)] {
            assert_eq!(
                plan(group, &fact_on(stream, kind, payload)),
                Err(Stop::Data)
            );
        }
    }
}

#[test]
fn a_group_passes_over_the_other_groups_types() {
    for group in GROUPS {
        for other in GROUPS.into_iter().filter(|other| *other != group) {
            for kind in other.replay().event_types {
                assert_eq!(plan(group, &fact_on("s", kind, json!(1))), Ok(vec![]));
            }
        }
        assert_eq!(
            plan(
                group,
                &fact_on("s", "catalog.catalog-item.published", json!(1))
            ),
            Ok(vec![])
        );
    }
}

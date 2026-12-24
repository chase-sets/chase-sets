use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const INCUMBENT: &str = include_str!("../../projection.ts");
const SCHEMA: &str = include_str!("../../schema.ts");

fn some(values: &[&str]) -> Vec<Option<String>> {
    values.iter().map(|v| Some((*v).to_owned())).collect()
}

fn fact(kind: &str, stream: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version: 3,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

/// The plan of `marketplace.listing.<kind>` in listing `lst_1`'s stream.
fn listing(kind: &str, payload: Value) -> Result<Option<Plan>, Stop> {
    marketplace(&fact(
        &format!("marketplace.listing.{kind}"),
        "marketplace.listing-lst_1",
        payload,
    ))
}

/// The plan of a seller availability or order capacity fact.
fn seller(kind: &str, payload: Value) -> Result<Option<Plan>, Stop> {
    marketplace(&fact(kind, "marketplace.seller-acc_1", payload))
}

fn write(plan: Result<Option<Plan>, Stop>) -> (Statement, Then) {
    match plan {
        Ok(Some(Plan::Write { statement, then })) => (statement, then),
        other => panic!("{other:?}"),
    }
}

fn updated() -> Then {
    Then::PatchUpdated("lst_1".into())
}

#[test]
fn the_replays_name_the_incumbent_group() {
    for (replay, source, version) in [(CATALOG, "catalog", 1), (MARKETPLACE, "marketplace", 2)] {
        assert!(replay.valid());
        assert_eq!((replay.source, replay.version), (source, version));
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{source}:v{version}")
        );
        assert_eq!(replay.lease, LEASE);
    }
    assert_eq!(LEASE, format!("projection-group:marketplace.{PROJECTION}"));
}

/// Both members are the incumbent subscriptions as Marketplace's worker graph
/// declares them, in the order the group runs them, so a change there fails
/// here.
#[test]
fn the_replays_match_the_worker_graph_contract() {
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
    assert_eq!(found.len(), 2);
    for (s, replay, order, types) in [
        (found[0], CATALOG, CATALOG_ORDER, &CATALOG_EVENT_TYPES[..]),
        (
            found[1],
            MARKETPLACE,
            MARKETPLACE_ORDER,
            &MARKETPLACE_EVENT_TYPES[..],
        ),
    ] {
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(s["order"], json!(order));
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
        assert_eq!(s["eventTypes"], json!(types));
        // Every subscribed type has a handler, so none is read past unclaimed.
        let handlers = s["handlers"].as_object().unwrap();
        assert_eq!(handlers.len(), types.len());
        assert!(types.iter().all(|t| handlers.contains_key(*t)));
    }
}

/// The incumbent group truncates its three tables at the default revision,
/// after its composition root clears the staged measure parts.
#[test]
fn the_group_declares_a_truncating_reset() {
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
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    assert_eq!(
        groups[0]["sourceContextNames"],
        json!([CATALOG.source, MARKETPLACE.source])
    );
    assert_eq!(groups[0].get("projectionRevision"), None);
    assert_eq!((CATALOG.revision, MARKETPLACE.revision), (1, 1));
    let index = include_str!("../../../../../index.ts");
    let reset = index
        .split("group.projectionName === \"marketplace-listing-projection\"")
        .nth(1)
        .unwrap();
    let parts = reset
        .find("await resetProductMeasurePublicationParts(")
        .unwrap();
    let truncate = reset
        .find("await db.query(`TRUNCATE TABLE ${group.ownedTables.map(assertSqlIdentifier).join(\", \")}`);")
        .unwrap();
    assert!(parts < truncate);
}

/// The patch reads every column of the page and no other, the numeric amounts
/// as text, so a column added to the page fails here until it is named.
#[test]
fn the_page_read_names_every_column() {
    let table = "marketplace_listing_pages";
    let body = SCHEMA
        .split(&format!("CREATE TABLE IF NOT EXISTS {table} (\n"))
        .nth(1)
        .and_then(|rest| rest.split("\n);").next())
        .unwrap();
    let expected: Vec<String> = body
        .lines()
        .map(|line| {
            let mut words = line.split_whitespace();
            let (name, kind) = (words.next().unwrap(), words.next().unwrap());
            if kind.starts_with("numeric") {
                format!("{name}::text AS {name}")
            } else {
                name.to_owned()
            }
        })
        .collect();
    assert_eq!(
        LISTING,
        format!(
            "SELECT {} FROM {table} WHERE listing_id = $1",
            expected.join(", ")
        )
    );
    let mut added = 0;
    for alter in SCHEMA.split(&format!("ALTER TABLE {table}\n")).skip(1) {
        let alter = alter.split([';', '`']).next().unwrap();
        for column in alter.split("ADD COLUMN IF NOT EXISTS ").skip(1) {
            let name = column.split_whitespace().next().unwrap();
            assert!(expected.iter().any(|c| c == name), "{name}");
            added += 1;
        }
    }
    assert!(added > 0);
}

/// Every statement is the incumbent's text with its binds, in its order, so an
/// edit there fails here.
#[test]
fn the_statements_are_the_incumbent_text() {
    let window = "$7 AND availability.away_window_scope IN ('offers', 'both')";
    assert!(INCUMBENT.contains(&format!("const keepOffersWindow = \"{window}\";")));
    let incumbent = INCUMBENT.replace("${keepOffersWindow}", window);
    let mut from = 0;
    for (sql, binds) in [
        (
            WRITE_EVIDENCE,
            r#"    [listingId, JSON.stringify(next), event.timing.recordedAt],"#,
        ),
        (
            PAUSED,
            r#"      [
        listingId,
        event.timing.recordedAt,
        reason,
        reason === "inventory-capacity" ? (data.inventoryCapacityRecoveryBlock ?? null) : null,
      ],"#,
        ),
        (
            CREATED,
            r#"        [
          data.listingId,
          data.accountId,
          data.inventoryItemId,
          data.catalogItemId,
          data.productId,
          data.itemLanguageCode ?? null,
          data.itemTitle,
          data.itemSubtitle,
          JSON.stringify(Array.isArray(data.selectedOptions) ? data.selectedOptions : []),
          data.productSummary,
          data.productMeasureSnapshot && typeof data.productMeasureSnapshot === "object"
            ? JSON.stringify(data.productMeasureSnapshot)
            : null,
          data.gradedCard === null || typeof data.gradedCard !== "object" ? null : JSON.stringify(data.gradedCard),
          data.storageLocationName,
          data.shipFromCode,
          JSON.stringify(data.shipFromAddress),
          data.priceAmount,
          typeof data.priceCurrencyCode === "string" ? data.priceCurrencyCode : null,
          event.streamVersion,
          data.marketplaceSalesFeeUnitAmount,
          data.sellerNetUnitAmount,
          data.shippingAllowancePercentageBps ?? 500,
          data.termsScheduleId,
          data.termsAgreementId,
          data.termsResolvedAt,
          data.feeQuoteFingerprint ?? null,
          JSON.stringify(Array.isArray(data.feeLocks) ? data.feeLocks : []),
          data.quantityCap,
          data.purchaseLimits?.maxUnitsPerOrder ?? null,
          data.purchaseLimits?.maxUnitsPerDay ?? null,
          data.purchaseLimits?.maxUnitsPerCustomerAccount ?? null,
          data.evidenceRequirements && typeof data.evidenceRequirements === "object"
            ? JSON.stringify(data.evidenceRequirements)
            : null,
          JSON.stringify(Array.isArray(data.evidence) ? data.evidence : []),
          event.timing.recordedAt,
          data.followsStock === true,
        ],"#,
        ),
        (
            REPLACE,
            r#"        [
          data.catalogItemId,
          JSON.stringify(Array.isArray(data.products) ? data.products : []),
          event.timing.recordedAt,
        ],"#,
        ),
        (
            PHOTOS_ADDED,
            r#"        [listingId, JSON.stringify(Array.isArray(evidence) ? evidence : []), event.timing.recordedAt],"#,
        ),
        (
            REQUIREMENTS,
            r#"        [listingId, JSON.stringify(evidenceRequirements), event.timing.recordedAt],"#,
        ),
        (
            PRICE,
            r#"        [
          listingId,
          priceAmount,
          typeof priceCurrencyCode === "string" ? priceCurrencyCode : null,
          event.streamVersion,
          marketplaceSalesFeeUnitAmount,
          sellerNetUnitAmount,
          shippingAllowancePercentageBps ?? 500,
          termsScheduleId,
          termsAgreementId,
          termsResolvedAt,
          feeQuoteFingerprint,
          JSON.stringify(Array.isArray(feeLocks) ? feeLocks : []),
          event.timing.recordedAt,
        ],"#,
        ),
        (
            QUANTITY_CAP,
            r#"        [
          listingId,
          quantityCap,
          marketplaceSalesFeeUnitAmount,
          sellerNetUnitAmount,
          shippingAllowancePercentageBps ?? 500,
          termsScheduleId,
          termsAgreementId,
          termsResolvedAt,
          feeQuoteFingerprint,
          JSON.stringify(Array.isArray(feeLocks) ? feeLocks : []),
          hasPurchaseLimits,
          purchaseLimits?.maxUnitsPerOrder ?? null,
          purchaseLimits?.maxUnitsPerDay ?? null,
          purchaseLimits?.maxUnitsPerCustomerAccount ?? null,
          event.timing.recordedAt,
          followsStock ?? null,
        ],"#,
        ),
        (
            PURCHASE_LIMITS,
            r#"        [
          listingId,
          purchaseLimits.maxUnitsPerOrder,
          purchaseLimits.maxUnitsPerDay,
          purchaseLimits.maxUnitsPerCustomerAccount,
          event.timing.recordedAt,
        ],"#,
        ),
        (
            CERTIFICATION,
            r#"        [listingId, event.data.certificationNumber, event.timing.recordedAt],"#,
        ),
        (
            PUBLISHED,
            r#"        [listingId, event.timing.recordedAt],"#,
        ),
        (
            WITHDRAWN,
            r#"        [listingId, event.timing.recordedAt],"#,
        ),
        (
            DISABLED,
            r#"        [
          data.accountId,
          data.reasonCategory,
          data.availableAgainOn,
          data.availableAgainAt ?? null,
          data.disabledAt,
          event.timing.recordedAt,
          data.preserveOtherSide === true,
        ],"#,
        ),
        (
            ENABLED,
            r#"        [data.accountId, data.enabledAt, event.timing.recordedAt],"#,
        ),
        (
            CAPACITY,
            r#"        [data.accountId, data.maxOpenOrders, event.timing.recordedAt],"#,
        ),
        (
            OFFERS_DISABLED,
            r#"        [accountId, reasonCategory, availableAgainAt, event.timing.recordedAt, event.streamVersion],"#,
        ),
        (
            OFFERS_ENABLED,
            r#"        [accountId, event.timing.recordedAt, event.streamVersion],"#,
        ),
        (
            CAPACITY_CLEARED,
            r#"        [data.accountId, event.timing.recordedAt],"#,
        ),
        (
            WINDOW_SCHEDULED,
            r#"        [
          data.accountId,
          data.startsAt,
          data.endsAt,
          data.reasonCategory,
          data.scope ?? "listings",
          event.timing.recordedAt,
        ],"#,
        ),
        (
            WINDOW_CANCELLED,
            r#"        [data.accountId, event.timing.recordedAt],"#,
        ),
    ] {
        let text = format!("`{sql}`,\n{binds}\n");
        let at = incumbent[from..]
            .find(&text)
            .unwrap_or_else(|| panic!("{text}"));
        from += at + text.len();
    }
    // These, the two reads and nothing else.
    assert_eq!(
        incumbent.matches("b.query(").count() + incumbent.matches("b.query<{").count(),
        22
    );
    assert!(incumbent.contains(&format!("\"{READ_EVIDENCE}\",\n    [listingId],")));
    assert!(incumbent.contains(
        "\"SELECT * FROM marketplace_listing_pages WHERE listing_id = $1\", [listingId]);"
    ));
}

/// What surrounds each statement: the missing-page throws, the patches and
/// the photo edits.
#[test]
fn what_follows_a_write_is_the_incumbent_code() {
    let handlers = INCUMBENT
        .split("export function buildMarketplaceListingProjectionHandlers(")
        .nth(1)
        .unwrap();
    for (text, count) in [
        (
            "assertUpdatedListingRow(result, event.type, listingId);\n",
            8,
        ),
        ("await emitListingPatch(db, event, listingId);", 9),
        ("await emitListingPatch(db, event, data.listingId);", 1),
        (
            "await emitListingPatch(projectionDb, event, row.listing_id);",
            1,
        ),
        ("await transformListingPhotos(db, event, listingId, ", 4),
        (
            "if (flipped.rows.length > 0) {\n        await emitBuyerAccountOfferMatchPatches(projectionDb, event, accountId, \"-away\");",
            2,
        ),
        (
            "        const existing = await loadRealtimeListing(db, listingId);
        if (!existing) {
          throw new Error(`Cannot project ${event.type} for missing marketplace listing ${listingId}.`);
        }
        return;",
            1,
        ),
        ("photo.photoId === data.photoId", 2),
        (
            "photo.photoId === data.replacedPhotoId ? { ...photo, status: \"replaced\" } : photo)),\n        data.photo,",
            1,
        ),
        (
            "photo.photoId === data.photoId ? { ...photo, status: \"removed\" } : photo",
            1,
        ),
        (
            "                slotId: data.slotId,
                viewKind: data.viewKind,
                altText: data.altText,
                capturedAt: data.capturedAt,",
            1,
        ),
        (
            "new Map(data.orderedPhotoIds.map((id, index) => [id, index]))",
            1,
        ),
        (
            "{ ...photo, sortOrder: orderIndex.get(String(photo.photoId)) }",
            1,
        ),
    ] {
        assert_eq!(handlers.matches(text).count(), count, "{text}");
    }
    let topics = include_str!("../../../../../support/realtime-support/topics.ts");
    assert!(
        topics.contains("accountListings: (accountId: string) => `account:${accountId}:listings`,")
    );
    let patches = include_str!("../../../../../support/realtime-support/projection-patches.ts");
    assert!(patches.contains(
        "  return {
    kind: \"projection.patch\",
    context: \"marketplace\",
    projection: \"marketplace-listing-projection\",
    topics,
    changes: [
      {
        op: \"upsert\",
        entity: \"marketplace.sellerListing\",
        id: listing.listing_id,
        value: listing,
      },
    ],
  };"
    ));
}

#[test]
fn a_created_listing_binds_every_member() {
    let (statement, then) = write(listing(
        "created",
        json!({
            "listingId": "lst_9", "accountId": "acc_1", "inventoryItemId": "inv_1",
            "catalogItemId": "cat_1", "productId": "prd_1", "itemLanguageCode": "en",
            "itemTitle": "Card", "itemSubtitle": "Set", "selectedOptions": [{"optionId": "o"}],
            "productSummary": "NM", "productMeasureSnapshot": {"v": 1}, "gradedCard": {"g": 10},
            "storageLocationName": "Shelf", "shipFromCode": "US-NY", "shipFromAddress": {"city": "x"},
            "priceAmount": "12.50", "priceCurrencyCode": "USD",
            "marketplaceSalesFeeUnitAmount": "1.00", "sellerNetUnitAmount": "11.50",
            "shippingAllowancePercentageBps": 250, "termsScheduleId": "ts", "termsAgreementId": "ta",
            "termsResolvedAt": "t", "feeQuoteFingerprint": "fp", "feeLocks": [1],
            "quantityCap": 4, "followsStock": true,
            "purchaseLimits": {"maxUnitsPerOrder": 1, "maxUnitsPerDay": 2, "maxUnitsPerCustomerAccount": 3},
            "evidenceRequirements": {"r": true}, "evidence": [{"photoId": "p"}],
        }),
    ));
    assert_eq!(statement.sql, CREATED);
    assert_eq!(
        statement.values,
        some(&[
            "lst_9",
            "acc_1",
            "inv_1",
            "cat_1",
            "prd_1",
            "en",
            "Card",
            "Set",
            r#"[{"optionId":"o"}]"#,
            "NM",
            r#"{"v":1}"#,
            r#"{"g":10}"#,
            "Shelf",
            "US-NY",
            r#"{"city":"x"}"#,
            "12.50",
            "USD",
            "3",
            "1.00",
            "11.50",
            "250",
            "ts",
            "ta",
            "t",
            "fp",
            "[1]",
            "4",
            "1",
            "2",
            "3",
            r#"{"r":true}"#,
            r#"[{"photoId":"p"}]"#,
            AT,
            "true",
        ])
    );
    // The patch reads the payload's listing, not the stream's.
    assert_eq!(then, Then::Patch(Some("lst_9".into())));
}

#[test]
fn a_created_listing_defaults_what_the_payload_omits() {
    let (statement, then) = write(listing("created", json!({})));
    let set: Vec<(usize, &str)> = statement
        .values
        .iter()
        .enumerate()
        .filter_map(|(i, v)| v.as_deref().map(|v| (i + 1, v)))
        .collect();
    // A missing address stays NULL, which the page's column refuses.
    assert_eq!(
        set,
        [
            (9, "[]"),
            (18, "3"),
            (21, "500"),
            (26, "[]"),
            (32, "[]"),
            (33, AT),
            (34, "false")
        ]
    );
    assert_eq!(then, Then::Patch(None));
    // Shapes the incumbent checks before it binds them.
    let (statement, _) = write(listing(
        "created",
        json!({"selectedOptions": {}, "productMeasureSnapshot": "text", "gradedCard": 1,
            "shipFromAddress": null, "priceCurrencyCode": 840, "feeLocks": "x",
            "purchaseLimits": "none", "evidenceRequirements": [], "evidence": null}),
    ));
    for (index, value) in [
        (9, Some("[]")),
        (11, None),
        (12, None),
        (15, Some("null")),
        (17, None),
        (26, Some("[]")),
        (28, None),
        (31, Some("[]")),
        (32, Some("[]")),
    ] {
        assert_eq!(statement.values[index - 1].as_deref(), value, "${index}");
    }
}

#[test]
fn a_listing_update_throws_without_its_page() {
    for (kind, payload, sql, values) in [
        (
            "photos-added",
            json!({"evidence": {"a": 1}}),
            PHOTOS_ADDED,
            some(&["lst_1", "[]", AT]),
        ),
        (
            "evidence-requirements-refreshed",
            json!({"evidenceRequirements": null}),
            REQUIREMENTS,
            some(&["lst_1", "null", AT]),
        ),
        (
            "evidence-requirements-refreshed",
            json!({}),
            REQUIREMENTS,
            vec![Some("lst_1".into()), None, Some(AT.into())],
        ),
        (
            "purchase-limits-updated",
            json!({"purchaseLimits": {"maxUnitsPerOrder": 2, "maxUnitsPerDay": null}}),
            PURCHASE_LIMITS,
            vec![
                Some("lst_1".into()),
                Some("2".into()),
                None,
                None,
                Some(AT.into()),
            ],
        ),
        (
            "certification-number-set",
            json!({"certificationNumber": 123}),
            CERTIFICATION,
            some(&["lst_1", "123", AT]),
        ),
        ("published", json!({}), PUBLISHED, some(&["lst_1", AT])),
        ("withdrawn", json!({}), WITHDRAWN, some(&["lst_1", AT])),
    ] {
        assert_eq!(
            write(listing(kind, payload)),
            (Statement { sql, values }, updated()),
            "{kind}"
        );
    }
}

#[test]
fn a_pause_records_who_paused() {
    for (kind, payload, reason, block) in [
        ("paused", json!({}), Some("seller"), None),
        (
            "paused",
            json!({"reason": null, "inventoryCapacityRecoveryBlock": "b"}),
            Some("seller"),
            None,
        ),
        (
            "paused",
            json!({"reason": "inventory-capacity", "inventoryCapacityRecoveryBlock": "b"}),
            Some("inventory-capacity"),
            Some("b"),
        ),
        (
            "paused",
            json!({"reason": "inventory-capacity"}),
            Some("inventory-capacity"),
            None,
        ),
        ("auto-unlisted", json!({"reason": ["x"]}), None, None),
        ("operator-unlisted", json!({"reason": "seller"}), None, None),
    ] {
        let (statement, then) = write(listing(kind, payload));
        assert_eq!(statement.sql, PAUSED);
        assert_eq!(
            statement.values,
            vec![
                Some("lst_1".into()),
                Some(AT.into()),
                reason.map(str::to_owned),
                block.map(str::to_owned),
            ]
        );
        assert_eq!(then, updated());
    }
}

#[test]
fn a_price_is_fenced_by_the_stream_version() {
    let (statement, then) = write(listing(
        "price-updated",
        json!({"priceAmount": 3.5, "priceCurrencyCode": "EUR", "marketplaceSalesFeeUnitAmount": "0.35",
            "sellerNetUnitAmount": "3.15", "termsScheduleId": null, "termsAgreementId": "ta",
            "termsResolvedAt": "t", "feeQuoteFingerprint": "fp"}),
    ));
    assert_eq!(statement.sql, PRICE);
    let mut values = some(&[
        "lst_1", "3.5", "EUR", "3", "0.35", "3.15", "500", "", "ta", "t", "fp", "[]", AT,
    ]);
    values[7] = None;
    assert_eq!(statement.values, values);
    assert_eq!(then, Then::PatchPriced("lst_1".into()));
}

#[test]
fn a_quantity_cap_keeps_or_replaces_the_purchase_limits() {
    let limits = |payload: Value| {
        let (statement, then) = write(listing("quantity-cap-updated", payload));
        assert_eq!(statement.sql, QUANTITY_CAP);
        assert_eq!(then, updated());
        assert_eq!(statement.values.len(), 16);
        assert_eq!(statement.values[1].as_deref(), Some("7"));
        statement.values[10..14].to_vec()
    };
    assert_eq!(
        limits(json!({"quantityCap": 7})),
        [Some("false".into()), None, None, None]
    );
    // A null is not undefined: it clears all three.
    assert_eq!(
        limits(json!({"quantityCap": 7, "purchaseLimits": null})),
        [Some("true".into()), None, None, None]
    );
    assert_eq!(
        limits(json!({"quantityCap": 7, "purchaseLimits": {"maxUnitsPerDay": 5}})),
        [Some("true".into()), None, Some("5".into()), None]
    );
}

#[test]
fn a_quantity_cap_says_whether_the_listing_follows_stock_or_keeps_what_the_page_says() {
    let follows = |payload: Value| {
        let (statement, _) = write(listing("quantity-cap-updated", payload));
        statement.values[15].clone()
    };
    assert_eq!(follows(json!({"quantityCap": 7})), None);
    for says in [true, false] {
        assert_eq!(
            follows(json!({"quantityCap": 7, "followsStock": says})),
            Some(says.to_string())
        );
    }
}

#[test]
fn a_photo_edit_reads_the_page_first() {
    let photos = |kind, payload| match listing(kind, payload) {
        Ok(Some(Plan::Photos { listing, at, edit })) => {
            assert_eq!((listing.as_str(), at.as_str()), ("lst_1", AT));
            edit
        }
        other => panic!("{other:?}"),
    };
    assert_eq!(
        photos("photo-classified", json!({"photoId": "p", "slotId": null})),
        Edit::Classify {
            photo: Some(json!("p")),
            fields: vec![
                ("slotId", Some(Value::Null)),
                ("viewKind", None),
                ("altText", None),
                ("capturedAt", None),
            ],
        }
    );
    assert_eq!(
        photos("photo-replaced", json!({"replacedPhotoId": "p"})),
        Edit::Replace {
            photo: Some(json!("p")),
            with: Value::Null,
        }
    );
    assert_eq!(
        photos("photo-removed", json!({})),
        Edit::Remove { photo: None }
    );
    assert_eq!(
        photos(
            "photos-reordered",
            json!({"orderedPhotoIds": ["a", 2, "a"]})
        ),
        Edit::reorder(&[json!("a"), json!(2), json!("a")])
    );
}

#[test]
fn seller_availability_and_capacity_patch_no_listing() {
    for (kind, payload, sql, values) in [
        (
            "marketplace.seller-listing-availability.disabled",
            json!({"accountId": "acc_1", "reasonCategory": "vacation", "availableAgainOn": "2026-12-20",
                "disabledAt": "d", "preserveOtherSide": true}),
            DISABLED,
            vec![
                Some("acc_1"),
                Some("vacation"),
                Some("2026-12-20"),
                None,
                Some("d"),
                Some(AT),
                Some("true"),
            ],
        ),
        (
            "marketplace.seller-listing-availability.disabled",
            // Only `true` itself keeps the other side.
            json!({"accountId": "acc_1", "availableAgainAt": "r", "preserveOtherSide": "true"}),
            DISABLED,
            vec![
                Some("acc_1"),
                None,
                None,
                Some("r"),
                None,
                Some(AT),
                Some("false"),
            ],
        ),
        (
            "marketplace.seller-listing-availability.enabled",
            json!({"accountId": "acc_1", "enabledAt": "e"}),
            ENABLED,
            vec![Some("acc_1"), Some("e"), Some(AT)],
        ),
        (
            "marketplace.seller-listing-availability.away-window-scheduled",
            json!({"accountId": "acc_1", "startsAt": "s", "endsAt": null, "reasonCategory": "other"}),
            WINDOW_SCHEDULED,
            vec![
                Some("acc_1"),
                Some("s"),
                None,
                Some("other"),
                Some("listings"),
                Some(AT),
            ],
        ),
        (
            "marketplace.seller-listing-availability.away-window-scheduled",
            json!({"accountId": "acc_1", "startsAt": "s", "endsAt": "n", "scope": "both"}),
            WINDOW_SCHEDULED,
            vec![
                Some("acc_1"),
                Some("s"),
                Some("n"),
                None,
                Some("both"),
                Some(AT),
            ],
        ),
        (
            "marketplace.seller-listing-availability.away-window-cancelled",
            json!({"accountId": "acc_1", "cancelledAt": "c"}),
            WINDOW_CANCELLED,
            vec![Some("acc_1"), Some(AT)],
        ),
        (
            "marketplace.seller-order-capacity.set",
            json!({"accountId": "acc_1", "maxOpenOrders": 4}),
            CAPACITY,
            vec![Some("acc_1"), Some("4"), Some(AT)],
        ),
        (
            "marketplace.seller-order-capacity.cleared",
            json!({"accountId": "acc_1"}),
            CAPACITY_CLEARED,
            vec![Some("acc_1"), Some(AT)],
        ),
    ] {
        let values = values.into_iter().map(|v| v.map(str::to_owned)).collect();
        assert_eq!(
            write(seller(kind, payload)),
            (Statement { sql, values }, Then::Nothing),
            "{kind}"
        );
    }
}

#[test]
fn offers_going_away_or_coming_back_patch_the_sellers_offers() {
    assert_eq!(
        write(seller(
            "marketplace.seller-listing-availability.offers-disabled",
            json!({"accountId": "acc_1", "reasonCategory": "vacation", "availableAgainAt": "r"})
        )),
        (
            Statement {
                sql: OFFERS_DISABLED,
                values: some(&["acc_1", "vacation", "r", AT, "3"]),
            },
            Then::PatchOffers(Some("acc_1".into()))
        )
    );
    assert_eq!(
        write(seller(
            "marketplace.seller-listing-availability.offers-enabled",
            json!({"accountId": "acc_1"})
        )),
        (
            Statement {
                sql: OFFERS_ENABLED,
                values: some(&["acc_1", AT, "3"]),
            },
            Then::PatchOffers(Some("acc_1".into()))
        )
    );
}

#[test]
fn a_throw_in_the_incumbent_quarantines() {
    for payload in [json!({}), json!({"purchaseLimits": null})] {
        assert_eq!(
            listing("purchase-limits-updated", payload),
            Err(Stop::Poison("purchaseLimits"))
        );
    }
    // A member of a number is undefined, which binds NULL.
    assert!(listing("purchase-limits-updated", json!({"purchaseLimits": 1})).is_ok());
    for ids in [json!(null), json!("p"), json!({"0": "p"})] {
        assert_eq!(
            listing("photos-reordered", json!({"orderedPhotoIds": ids})),
            Err(Stop::Poison("orderedPhotoIds"))
        );
    }
    assert_eq!(
        listing("photos-reordered", json!({})),
        Err(Stop::Poison("orderedPhotoIds"))
    );
}

#[test]
fn an_unported_bind_or_payload_stalls() {
    for (stop, field) in [
        (listing("created", json!({"listingId": ["l"]})), "listingId"),
        (
            listing("created", json!({"purchaseLimits": {"maxUnitsPerDay": {}}})),
            "maxUnitsPerDay",
        ),
        (
            listing("price-updated", json!({"priceAmount": {"a": 1}})),
            "priceAmount",
        ),
        (listing("paused", json!({"reason": []})), "reason"),
        (
            seller(
                "marketplace.seller-order-capacity.cleared",
                json!({"accountId": {}}),
            ),
            "accountId",
        ),
    ] {
        assert_eq!(stop, Err(Stop::Coercion(field)));
    }
    assert_eq!(listing("published", json!([])), Err(Stop::Data));
    assert_eq!(listing("created", json!(null)), Err(Stop::Data));
    // A type outside the subscription is read past.
    assert_eq!(listing("archived", json!(1)), Ok(None));
}

/// `streamId.replace` neither checks the prefix nor removes a second one.
#[test]
fn a_listing_id_is_read_from_the_stream_without_a_check() {
    for (stream, id) in [
        ("marketplace.listing-", ""),
        ("other-lst_1", "other-lst_1"),
        (
            "marketplace.listing-marketplace.listing-a",
            "marketplace.listing-a",
        ),
    ] {
        let (statement, _) = write(marketplace(&fact(
            "marketplace.listing.published",
            stream,
            json!({}),
        )));
        assert_eq!(statement.values[0].as_deref(), Some(id));
    }
}

#[test]
fn a_measure_fact_replaces_the_items_listings() {
    for kind in CATALOG_EVENT_TYPES {
        assert_eq!(catalog(&fact(kind, "catalog.item-1", json!({}))), Ok(true));
        assert_eq!(
            catalog(&fact(kind, "catalog.item-1", json!([]))),
            Err(Stop::Data)
        );
    }
    assert_eq!(
        catalog(&fact("catalog.catalog-item.created", "s", json!(1))),
        Ok(false)
    );
    let data = |value: Value| value.as_object().unwrap().clone();
    assert_eq!(
        resolved(
            &data(json!({"catalogItemId": "cat_1", "products": [{"productId": "p"}]})),
            AT
        ),
        Ok(Statement {
            sql: REPLACE,
            values: some(&["cat_1", r#"[{"productId":"p"}]"#, AT]),
        })
    );
    assert_eq!(
        resolved(&data(json!({"products": {}})), AT).map(|s| s.values),
        Ok(vec![None, Some("[]".into()), Some(AT.into())])
    );
    assert_eq!(
        resolved(&data(json!({"catalogItemId": []})), AT),
        Err(Stop::Coercion("catalogItemId"))
    );
}

#[test]
fn a_patch_reads_loose_columns_as_none() {
    let row = |value: Value| value.as_object().unwrap().clone();
    let value = listing_value(row(json!({
        "listing_id": "lst_1", "account_id": "acc_1", "price_amount": "12.50",
        "product_measure_snapshot": "text", "graded_card": [1],
        "selected_options": {}, "evidence": [{"photoId": "p"}], "fee_locks": null,
        "evidence_requirements": "kept",
    })));
    let expected = json!({
        "listing_id": "lst_1", "account_id": "acc_1", "price_amount": "12.50",
        "product_measure_snapshot": null, "graded_card": [1],
        "selected_options": [], "evidence": [{"photoId": "p"}], "fee_locks": [],
        "evidence_requirements": "kept",
    });
    assert_eq!(Value::Object(value.clone()), expected);
    assert_eq!(
        listing_patch(&listings_topic("acc_1"), value),
        json!({"kind": "projection.patch", "context": "marketplace",
            "projection": "marketplace-listing-projection", "topics": ["account:acc_1:listings"],
            "changes": [{"op": "upsert", "entity": "marketplace.sellerListing", "id": "lst_1", "value": expected}]})
    );
}

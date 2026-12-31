use super::*;

const RCA: &str = "rca_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OTHER_RCA: &str = "rca_01ARZ3NDEKTSV4RRFFQ69G5FAW";
const RPT: &str = "rpt_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const LEA: &str = "lea_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OTHER_LEA: &str = "lea_01ARZ3NDEKTSV4RRFFQ69G5FAW";
const LST: &str = "lst_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const AT: &str = "2026-12-01T00:00:00.000Z";
const DIRECTED: &str = "2026-12-01T09:00:00-05:00";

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

fn directive(extra: Value) -> Fact {
    let data = json!({
        "actionId": RCA,
        "listingId": LST,
        "operatorUserId": null,
        "directedAt": DIRECTED,
    });
    fact(REMOVAL_DIRECTED, with(data, extra))
}

fn event(kind: &str, payload: Value) -> Fact {
    fact(&format!("marketplace.listing.{kind}"), payload)
}

fn created(extra: Value) -> Fact {
    let data = json!({ "listingId": LST, "accountId": "acc_1", "quantityCap": 2 });
    event("created", with(data, extra))
}

/// A listing on sale, then these events.
fn listed(after: Vec<Fact>) -> Vec<Fact> {
    let mut history = vec![created(json!({})), event("published", json!({}))];
    history.extend(after);
    history
}

fn over(history: &[Fact]) -> Result<Option<Decision>, Stop> {
    decide(
        history,
        &command(&directive(json!({}))).unwrap().unwrap(),
        LEA,
    )
}

fn enforced(extra: Value) -> Value {
    let data = json!({
        "version": 1,
        "listingEnforcementActionId": OTHER_LEA,
        "accountId": "acc_1",
        "occurredAt": AT,
        "source": "operator-unlist",
        "sourceActionId": OTHER_RCA,
    });
    with(data, extra)
}

fn by_operator(extra: Value) -> Fact {
    event(
        "operator-unlisted",
        json!({ "listingEnforcement": enforced(extra) }),
    )
}

fn by_reports(extra: Value, record: Value) -> Fact {
    let removal = with(
        json!({ "source": "automatic-report-threshold", "sourceActionId": RPT }),
        record,
    );
    let data = json!({
        "reportId": RPT,
        "reportCount": 3,
        "threshold": 3,
        "autoUnlistedAt": AT,
        "listingEnforcement": enforced(removal),
    });
    event("auto-unlisted", with(data, extra))
}

/// A channel-only creation's whole record.
fn channel_only(extra: Value) -> Fact {
    let mut data = json!({
        "schemaVersion": 2,
        "publicationScope": "channel-only",
        "nativeVisibility": "disabled",
        "nativeFeeState": "not-enrolled",
        "listingId": LST,
        "accountId": "acc_1",
        "evidence": [],
    });
    for key in [
        "inventoryItemId",
        "catalogItemId",
        "productId",
        "itemLanguageCode",
        "itemTitle",
        "itemSubtitle",
        "selectedOptions",
        "productSummary",
        "productMeasureSnapshot",
        "gradedCard",
        "storageLocationName",
        "shipFromCode",
        "shipFromAddress",
        "priceAmount",
        "priceCurrencyCode",
        "marketplaceSalesFeeUnitAmount",
        "sellerNetUnitAmount",
        "shippingAllowancePercentageBps",
        "termsScheduleId",
        "termsAgreementId",
        "termsResolvedAt",
        "feeQuoteFingerprint",
        "feeLocks",
        "quantityCap",
        "purchaseLimits",
        "evidenceRequirements",
    ] {
        data[key] = Value::Null;
    }
    event("created", with(data, extra))
}

#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    assert!(REPLAY.valid());
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(found.len(), 1);
    let s = found[0];
    assert_eq!(s["subscriptionName"], json!(SUBSCRIPTION));
    assert_eq!(s["handlerKind"], json!("reaction"));
    assert_eq!(s["sourceContextName"], json!(REPLAY.source));
    assert_eq!(s["targetContextName"], json!(REPLAY.target));
    assert_eq!(s["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(s["checkpointKey"], json!(CHECKPOINT));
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
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(
        CHECKPOINT,
        format!("{PROJECTION}:{}:v{}", REPLAY.source, REPLAY.version)
    );
    assert_eq!(
        LEASE,
        format!("projection-group:{}.{PROJECTION}", REPLAY.target)
    );
}

/// Marketplace declares a replay-only reaction group that owns no table.
#[test]
fn the_context_declares_the_reaction_and_its_reset() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let named = |list: &str, key: &str| -> Vec<Value> {
        context[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g[key] == json!(PROJECTION))
            .cloned()
            .collect()
    };
    let groups = named("projectionGroups", "projectionName");
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["handlerKind"], json!("reaction"));
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let reactions = named("eventReactions", "reactionName");
    assert_eq!(reactions.len(), 1);
    assert_eq!(reactions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(reactions[0]["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(reactions[0]["eventTypes"], json!(EVENT_TYPES));
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let reaction = include_str!("../../listing-moderation-reaction.ts");
    let domain = include_str!("../../../../domain/domain.ts");
    let target = include_str!("../../../../domain/target-price.ts");
    let runtime = include_str!("../../../../api/runtime.ts");
    let contract = include_str!(
        "../../../../../../../../contracts/event-core/public-event-payloads/marketplace.ts"
    );
    let pins = [
        (
            reaction,
            "    \"platform-operations.reported-content.listing-removal-directed\": async",
            "",
            0x93ba_f792_8fc2_e56f,
        ),
        (
            domain,
            "export function listingPhotoAssetRevision(",
            "export type MarketplaceGradedCardDetails",
            0xb96c_68bf_0a17_3593,
        ),
        (
            domain,
            "    case \"AutoUnlistListing\": {",
            "    case \"OperatorUnlistListing\": {",
            0x0074_6483_1f63_64b4,
        ),
        (
            domain,
            "    case \"OperatorUnlistListing\": {",
            "    case \"WithdrawListing\":",
            0x1fbe_5590_8930_b04f,
        ),
        (
            domain,
            "export const evolveMarketplaceListing",
            "function rejectInvalidListingEnforcement",
            0xcd9f_dae7_ede8_381b,
        ),
        (
            domain,
            "export function hydrateStoredListingPhoto(",
            "function mergeListingPhotos(",
            0xf5f2_e06e_1ff2_0cc2,
        ),
        (
            target,
            "export function listingPriceTargetKey(",
            "export function normalizeAcceptedListingPrice(",
            0xde5e_a9b4_6b79_4054,
        ),
        (
            runtime,
            "    operatorUnlistListing: async (params, context) => {",
            "    withdrawListing: async (params, context) => {",
            0x72de_0291_e707_20ff,
        ),
        (
            contract,
            "export function parseMarketplaceListingCreatedPayload(",
            "  for (const key of [\n",
            0x15df_bb82_2236_c07c,
        ),
        (
            contract,
            "export function parseMarketplaceListingAutoUnlistedPayload(",
            "export type MarketplaceReportSubmittedPayload",
            0xcda1_2403_3cfd_92bb,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let text = text.replace('\r', "");
            let start = text.find(from).unwrap();
            let end = match *to {
                "" => text.len(),
                to => start + text[start..].find(to).unwrap(),
            };
            let hash = text[start..end]
                .bytes()
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from} {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

#[test]
fn a_directive_becomes_the_listings_command() {
    assert_eq!(
        command(&directive(json!({}))),
        Ok(Some(Command {
            stream: format!("marketplace.listing-{LST}"),
            action: RCA.into(),
            directed_at: DIRECTED.into(),
        }))
    );
    assert_eq!(
        command(&fact("platform-operations.csat", json!([]))),
        Ok(None)
    );
    // Ids that no ULID mint made: the Create Listing page's, a Sell List
    // confirmation's, and the bootstrap platform admin as the operator.
    for listing in [
        "lst_f46cffe263134fbdaa36159b52f24c09",
        "lst_slc_chk_01_sll-2",
    ] {
        let named = json!({ "listingId": listing, "operatorUserId": "usr_platform_admin" });
        assert_eq!(
            command(&directive(named)).unwrap().unwrap().stream,
            format!("marketplace.listing-{listing}")
        );
    }
    let refused = directive(json!({ "listingId": "lst_not valid" }));
    assert_eq!(command(&refused), Err(Stop::Poison));
    let early = directive(json!({ "directedAt": "0999-12-31T00:00:00Z" }));
    assert_eq!(command(&early), Err(Stop::Time));
    assert_eq!(command(&fact(REMOVAL_DIRECTED, json!([]))), Err(Stop::Data));
}

#[test]
fn a_listing_on_sale_is_removed_with_the_directives_own_time() {
    let removed = Ok(Some(Decision {
        kind: OPERATOR_UNLISTED,
        payload: json!({
            "listingEnforcement": {
                "version": 1,
                "listingEnforcementActionId": LEA,
                "accountId": "acc_1",
                "occurredAt": DIRECTED,
                "source": "operator-unlist",
                "sourceActionId": RCA,
            },
        }),
    }));
    for on_sale in [
        vec![],
        vec![event("paused", json!({})), event("published", json!({}))],
        vec![
            event("withdrawn", json!({})),
            event("channel-activated", json!({})),
        ],
        // Removed by another source, then published again.
        vec![by_operator(json!({})), event("published", json!({}))],
        vec![
            by_reports(json!({}), json!({})),
            event("published", json!({})),
        ],
        // The rest of what a listing records leaves it on sale.
        vec![
            event("price-updated", json!({})),
            event("purchase-limits-updated", json!({})),
            event("certification-number-set", json!({})),
            event("photo-classified", json!({})),
            event("photo-removed", json!({})),
            event("evidence-requirements-refreshed", json!({})),
            event("quantity-cap-updated", json!({})),
            event("offer-commitment-recorded", json!({})),
            event("photos-reordered", json!({ "orderedPhotoIds": [] })),
            event("photos-added", json!({ "evidence": null })),
            event(
                "photo-replaced",
                json!({ "photo": { "assetRevision": "rev-1" } }),
            ),
            event(
                "target-price-accepted",
                json!({ "acceptedTargetPrice": { "target": {} } }),
            ),
        ],
    ] {
        assert_eq!(over(&listed(on_sale)), removed);
    }
}

#[test]
fn a_listing_off_sale_or_already_removed_for_this_action_is_left_alone() {
    assert_eq!(over(&[created(json!({}))]), Ok(None));
    let same = json!({ "sourceActionId": RCA });
    for after in [
        vec![event("paused", json!({}))],
        vec![event("withdrawn", json!({}))],
        // Recorded before removals had an identity.
        vec![event("auto-unlisted", json!({ "reportId": "any" }))],
        vec![by_operator(json!({}))],
        vec![by_reports(json!({}), json!({}))],
        vec![by_operator(same.clone())],
        // The action was followed once, whatever happened since.
        vec![by_operator(same), event("published", json!({}))],
        // A creation starts the listing over, off sale.
        vec![created(json!({}))],
    ] {
        assert_eq!(over(&listed(after)), Ok(None));
    }
}

#[test]
fn enough_reports_remove_a_listing_once() {
    let reported = Reported {
        report: RPT,
        at: AT,
        count: 3,
        threshold: 2,
    };
    let over = |after, reported| unlist(&fold(&listed(after)).unwrap(), reported, LEA);
    let removed = over(vec![], reported).unwrap().unwrap();
    assert_eq!(removed.kind, AUTO_UNLISTED);
    let record = json!({
        "listingEnforcementActionId": LEA,
        "source": "automatic-report-threshold",
        "sourceActionId": RPT,
    });
    let same = by_reports(json!({ "threshold": 2 }), record);
    assert_eq!(removed.payload, same.payload);
    // It is not removed for the same report again, nor off sale.
    let again = vec![
        by_reports(json!({}), json!({})),
        event("published", json!({})),
    ];
    assert_eq!(over(again, reported), Ok(None));
    assert_eq!(over(vec![event("paused", json!({}))], reported), Ok(None));
    for refused in [
        Reported {
            count: 1,
            ..reported
        },
        Reported {
            report: "rpt_1",
            ..reported
        },
        Reported {
            at: "yesterday",
            ..reported
        },
    ] {
        assert_eq!(over(vec![], refused), Err(Stop::Poison));
    }
}

#[test]
fn a_listing_is_on_sale_since_it_last_went_on_sale() {
    let on_sale = |after| fold(&listed(after)).unwrap().activated;
    assert_eq!(on_sale(vec![]), Some(1));
    // Publishing one that is on sale changes nothing.
    assert_eq!(on_sale(vec![event("published", json!({}))]), Some(1));
    let back = vec![
        event("paused", json!({})),
        event("channel-activated", json!({})),
    ];
    assert_eq!(on_sale(back), Some(3));
    assert_eq!(fold(&[created(json!({}))]).unwrap().activated, None);
}

#[test]
fn what_the_decision_refuses_quarantines() {
    // No listing, or one whose creation stored a null id.
    assert_eq!(over(&[]), Err(Stop::Poison));
    assert_eq!(over(&[event("published", json!({}))]), Err(Stop::Poison));
    let on_sale = |creation: Fact| over(&[creation, event("published", json!({}))]);
    assert_eq!(
        on_sale(created(json!({ "listingId": null }))),
        Err(Stop::Poison)
    );
    for account in [json!(null), json!(""), json!(" acc_1"), json!(1)] {
        let creation = created(json!({ "accountId": account }));
        assert_eq!(on_sale(creation), Err(Stop::Poison));
    }
    // An id stored as undefined is not null; an owner must be text.
    let without = |name: &str| {
        let mut creation = created(json!({}));
        creation.payload.as_object_mut().unwrap().remove(name);
        on_sale(creation)
    };
    assert!(without("listingId").unwrap().is_some());
    assert_eq!(without("accountId"), Err(Stop::Poison));
    // An owner is refused even where the listing is off sale.
    assert_eq!(
        over(&[created(json!({ "accountId": "" }))]),
        Err(Stop::Poison)
    );
    // The new id was used by another removal.
    let reused = json!({ "listingEnforcementActionId": LEA });
    let history = listed(vec![by_operator(reused.clone())]);
    assert_eq!(over(&history), Err(Stop::Poison));
    // But an action already followed is found first.
    let followed = with(reused, json!({ "sourceActionId": RCA }));
    assert_eq!(over(&listed(vec![by_operator(followed)])), Ok(None));
}

#[test]
fn a_stored_removal_the_aggregate_refuses_quarantines() {
    for refused in [
        by_operator(json!({ "extra": 1 })),
        by_operator(json!({ "version": 2 })),
        by_operator(json!({ "listingEnforcementActionId": "lea_1" })),
        by_operator(json!({ "accountId": "acc_2" })),
        by_operator(json!({ "accountId": " acc_1" })),
        by_operator(json!({ "source": "automatic-report-threshold" })),
        by_operator(json!({ "source": "automatic-report-threshold", "sourceActionId": RPT })),
        by_operator(json!({ "source": "seller" })),
        by_operator(json!({ "sourceActionId": RPT })),
        by_operator(json!({ "occurredAt": "2026-12-01" })),
        event("operator-unlisted", json!({})),
        event("operator-unlisted", json!({ "listingEnforcement": null })),
        by_reports(json!({ "extra": 1 }), json!({})),
        by_reports(
            json!({ "reportId": "rpt_01ARZ3NDEKTSV4RRFFQ69G5FAW" }),
            json!({}),
        ),
        by_reports(
            json!({ "autoUnlistedAt": "2026-12-01T00:00:00Z" }),
            json!({}),
        ),
        by_reports(json!({ "reportCount": 2 }), json!({})),
        by_reports(json!({ "reportCount": 3.5 }), json!({})),
        by_reports(json!({ "threshold": 0 }), json!({})),
        by_reports(json!({ "threshold": "3" }), json!({})),
        by_reports(
            json!({ "reportCount": 9_007_199_254_740_992_i64 }),
            json!({}),
        ),
        by_reports(json!({ "listingEnforcement": null }), json!({})),
        by_reports(
            json!({}),
            json!({ "source": "operator-unlist", "sourceActionId": OTHER_RCA }),
        ),
    ] {
        let history = listed(vec![refused]);
        assert_eq!(
            over(&history),
            Err(Stop::Poison),
            "{} {}",
            history[2].kind,
            history[2].payload
        );
    }
    // Off sale, repeated, or before the listing exists.
    let again = || event("published", json!({}));
    let same_id = by_operator(json!({ "sourceActionId": "rca_01ARZ3NDEKTSV4RRFFQ69G5FAX" }));
    let same_action = by_operator(json!({ "listingEnforcementActionId": LEA }));
    for after in [
        vec![event("paused", json!({})), by_operator(json!({}))],
        vec![by_operator(json!({})), again(), same_id],
        vec![by_operator(json!({})), again(), same_action],
    ] {
        assert_eq!(over(&listed(after)), Err(Stop::Poison));
    }
    assert_eq!(over(&[again(), by_operator(json!({}))]), Err(Stop::Poison));
    let early = by_operator(json!({ "occurredAt": "0999-12-31T00:00:00Z" }));
    assert_eq!(over(&listed(vec![early])), Err(Stop::Time));
    // jsonb keeps `3.0` and `1.0`, which JavaScript reads as whole numbers.
    let scaled = by_reports(json!({ "reportCount": 3.0 }), json!({ "version": 1.0 }));
    assert_eq!(over(&listed(vec![scaled])), Ok(None));
}

#[test]
fn a_history_the_aggregate_refuses_quarantines() {
    for refused in [
        event("archived", json!({})),
        fact("marketplace.csat-outcome-fact.v1", json!({})),
        event("paused", json!([])),
        event("photos-reordered", json!({})),
        event("photos-reordered", json!({ "orderedPhotoIds": "a" })),
        event("target-price-accepted", json!({})),
        event(
            "target-price-accepted",
            json!({ "acceptedTargetPrice": null }),
        ),
        event(
            "target-price-accepted",
            json!({ "acceptedTargetPrice": { "target": null } }),
        ),
        event("photos-added", json!({ "evidence": {} })),
        event("photos-added", json!({ "evidence": false })),
        event("photos-added", json!({ "evidence": [null] })),
        event("photos-added", json!({ "evidence": [{}] })),
        event(
            "photos-added",
            json!({ "evidence": [{ "assetRevision": null, "assetSet": { "sourceHash": 1 } }] }),
        ),
        event("photo-replaced", json!({})),
        event("photo-replaced", json!({ "photo": { "assetSet": null } })),
        created(json!({ "evidence": "a" })),
        created(json!({ "schemaVersion": 2 })),
        created(json!({ "publicationScope": "native" })),
        channel_only(json!({ "schemaVersion": 1 })),
        channel_only(json!({ "publicationScope": "native" })),
        channel_only(json!({ "nativeVisibility": "enabled" })),
        channel_only(json!({ "nativeFeeState": null })),
        channel_only(json!({ "note": "x" })),
    ] {
        let history = listed(vec![refused]);
        assert_eq!(
            over(&history),
            Err(Stop::Poison),
            "{} {}",
            history[2].kind,
            history[2].payload
        );
    }
    let hashed = json!({ "assetSet": { "sourceHash": "abc" } });
    for kept in [
        created(json!({ "evidence": [hashed, { "assetRevision": 1 }] })),
        channel_only(json!({})),
        channel_only(json!({ "schemaVersion": 2.0 })),
    ] {
        let history = [kept, event("channel-activated", json!({}))];
        assert!(over(&history).unwrap().is_some());
    }
}

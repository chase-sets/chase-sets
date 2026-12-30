use super::{
    address,
    ended::{self, End, Ending, Recorded, ends},
    money::Cents,
    order::{Authenticity, Draft, Group, Ids, Reservation, Terms, Units, events, groups, units},
    plan::{Listing, Offer, Priced, Stock, Usage, price},
    rates::Rates,
    *,
};
use chase_sets_projection_runner::package_plan::Policy;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "marketplace.offer-ofr_1".into(),
        version: 4,
        position: 9,
        kind: ACCEPTED.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn destination() -> Value {
    json!({
        "name": "Ada", "line1": "1 Main", "city": "Troy", "state": "ny",
        "postalCode": "12180", "country": "us",
    })
}

fn accepted() -> Value {
    json!({
        "offerId": "ofr_1", "buyerAccountId": "acc_b", "sellerAccountId": "acc_s",
        "listingId": "lst_1", "inventoryItemId": "itm_1", "inventoryItemVersion": 3,
        "listingVersion": 2, "catalogItemId": "cat_1", "productId": "cat_1::d:o",
        "itemTitle": "Card", "itemSubtitle": null,
        "selectedOptions": [{"dimensionId": "d", "optionId": "o"}],
        "productSummary": null, "priceAmount": "10.00", "priceCurrencyCode": "USD",
        "marketplaceSalesFeePercentageBps": 500, "marketplaceSalesFeeFixedAmount": "0.00",
        "marketplaceSalesFeeCapAmount": null, "marketplaceSalesFeeUnitAmount": "0.50",
        "sellerNetUnitAmount": "9.50", "shippingAllowancePercentageBps": 1000,
        "termsScheduleId": "sch_1", "termsAgreementId": null, "termsResolvedAt": AT,
        "feeQuoteFingerprint": "fp", "listingEvidencePolicyId": null,
        "listingEvidencePolicyVersion": null, "listingEvidencePolicyHash": "h",
        "listingEvidenceSnapshot": {"photos": []}, "quantityRequested": 2,
        "shippingDestinationSnapshot": destination(), "acceptedAt": AT,
    })
}

fn listed() -> Value {
    json!({
        "sellerAccountId": "acc_s", "inventoryItemId": "itm_1", "catalogItemId": "cat_1",
        "productId": "cat_1::d:o", "itemTitle": " Card ", "itemSubtitle": " ",
        "selectedOptions": [{"dimensionId": "d", "optionId": "o"}],
        "productSummary": "Raw",
        "productMeasureSnapshot": {
            "unitLengthInches": 3.5, "unitWidthInches": 2.5, "unitHeightInches": 0.012,
            "unitWeightOunces": 0.07, "physicalFlags": ["bendable"],
            "stackBehavior": "stackable", "measureVersion": "m1",
        },
        "gradedCard": null, "shipFromAddress": destination(),
        "shippingAllowancePercentageBps": 500, "unheldQuantity": 4,
        "maxUnitsPerOrder": null, "maxUnitsPerDay": null, "maxUnitsPerCustomerAccount": null,
    })
}

/// `value` with members replaced. A test that means a missing one says so.
fn with(mut value: Value, changes: Value) -> Value {
    for (name, change) in changes.as_object().unwrap() {
        value[name] = change.clone();
    }
    value
}

fn without(mut value: Value, name: &str) -> Value {
    value.as_object_mut().unwrap().remove(name);
    value
}

fn offer(changes: Value) -> Result<Offer, Stop> {
    Offer::read(with(accepted(), changes).as_object().unwrap())
}

fn listing(changes: Value) -> Result<Listing, Stop> {
    Listing::read(with(listed(), changes).as_object().unwrap())
}

fn priced(offered: Value, stocked: Value) -> Result<Priced, Stop> {
    price(&offer(offered)?, &listing(stocked)?, Usage::default(), true)
}

fn terms() -> Terms {
    Terms {
        source_type: SOURCE_TYPE,
        source: "ofr_1".into(),
        option: "standard",
        authenticity: None,
        policy: Policy::stored(None).unwrap(),
        rates: Rates::stored(None).unwrap(),
        now: AT.into(),
        card_variants: std::collections::HashMap::new(),
    }
}

/// The two payloads of a group's only order.
fn ordered(group: &Group) -> Result<[Value; 2], Stop> {
    let [draft] = &group.drafts[..] else {
        panic!("one order");
    };
    events(group, draft, &ids(draft), &terms())
}

fn ids(draft: &Draft) -> Ids {
    let reservations = draft.lines.iter().zip(1..).map(|(line, at)| Reservation {
        id: format!("rsv_{at}"),
        item: line.item.clone(),
        quantity: line.quantity,
        hold: None,
    });
    Ids {
        order: "ord_1".into(),
        lines: (1..=draft.lines.len())
            .map(|at| format!("oli_{at}"))
            .collect(),
        reservations: reservations.collect(),
    }
}

#[test]
fn the_replay_matches_the_worker_graph_contract_and_the_context() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    replayed(&contract, &context, &REPLAY, OWNED_TABLES);
    replayed(&contract, &context, &ENDED_REPLAY, ENDED_OWNED_TABLES);
    assert_eq!(CHECKPOINT, format!("{PROJECTION}:marketplace:v4"));
    assert_eq!(ENDED_CHECKPOINT, format!("{ENDED_PROJECTION}:checkout:v1"));
}

fn replayed(contract: &Value, context: &Value, replay: &Replay, tables: &[&str]) {
    let named = |within: &Value, list: &str, key: &str| -> Value {
        let entries = within[list].as_array().unwrap().iter();
        let found: Vec<_> = entries
            .filter(|entry| entry[key] == json!(replay.projection))
            .collect();
        assert_eq!(found.len(), 1, "{list}");
        found[0].clone()
    };
    assert!(replay.valid());
    let s = named(contract, "runners", "projectionName");
    assert_eq!(s["subscriptionName"], json!(replay.subscription));
    assert_eq!(s["handlerKind"], json!("reaction"));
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
    let lease = format!("projection-group:ordering.{}", replay.projection);
    assert_eq!(replay.lease, lease);
    let g = named(context, "projectionGroups", "projectionName");
    assert_eq!(g["handlerKind"], json!("reaction"));
    assert_eq!(g["resetStrategy"], json!("replay-only"));
    assert_eq!(g["ownedTables"], json!(tables));
    assert_eq!(g["sourceContextNames"], json!([replay.source]));
    assert!(g.get("projectionRevision").is_none());
    assert_eq!(replay.revision, 1);
    let r = named(context, "eventReactions", "reactionName");
    assert_eq!(r["sourceContextName"], json!(replay.source));
    assert_eq!(r["subscriptionVersion"], json!(replay.version));
    assert_eq!(r["eventTypes"], json!(replay.event_types));
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let index = include_str!("../../../../../../index.ts");
    let supply = include_str!("../../../supply/supply-queries.ts");
    let runtime = include_str!("../../../../api/runtime.ts");
    let domain = include_str!("../../../../domain/domain.ts");
    let common = include_str!("../../../../domain/common.ts");
    let policies = include_str!("../../../../domain/policies.ts");
    let capacity = include_str!("../../../../api/order-capacity.ts");
    let unfinished = include_str!("../../unfinished-offer-batch.ts");
    let units_claimed = include_str!("../../../../api/listing-quantity-claims.ts");
    let pins = [
        (
            index,
            "const acceptedOfferInputWaitMs",
            "\nfunction createPaymentCaptureDispatchError",
            0x01b1_39e8_2b4f_2849,
        ),
        (
            index,
            "\"marketplace.ordering-marketplace-offer-acceptance\": () =>",
            "params.context,\n                );\n",
            0x98ce_a4b2_2553_181b,
        ),
        (
            unfinished,
            "export function acceptedOfferBatchSize",
            "\n}\n",
            0xfa59_881b_bb0e_f600,
        ),
        (
            unfinished,
            "function endedOfferBatchKey",
            "\n}\n",
            0x8d91_3d06_49ea_edcd,
        ),
        (
            unfinished,
            "export async function lockAcceptedOfferBatch",
            "\n}\n",
            0xe0ab_52c2_2ac4_2938,
        ),
        (
            unfinished,
            "export async function findEndedOfferBatchSize",
            "\n}\n",
            0x8ee7_d096_0c8d_f608,
        ),
        (
            unfinished,
            "export function buildUnfinishedOfferBatchReactionHandlers",
            "\n}\n",
            0x3576_884a_4baa_6495,
        ),
        (
            index,
            "\"checkout.ordering-unfinished-offer-batch\": () =>",
            "),\n            ),\n",
            0xffd8_1457_5a2b_9caa,
        ),
        (
            include_str!("../../../supply/supply-projection.ts"),
            "    \"marketplace.offer.accepted\": async (",
            "    \"marketplace.seller-order-capacity.set\": async (",
            0x49ba_930b_40fc_b09f,
        ),
        (
            supply,
            "function normalizeVersionSelection",
            "\n}\n",
            0xf6b1_11e9_f374_6a5f,
        ),
        (
            supply,
            "export async function getOrderingSupplyCandidateByListingId",
            "\nfunction availableFeeLocks",
            0x6d97_b919_992f_6a1c,
        ),
        (
            supply,
            "export async function explainUnavailableCommittedListing",
            "\n}\n",
            0x22c4_941b_5743_8b68,
        ),
        (
            supply,
            "function productMeasureFromUnknown",
            "\nexport ",
            0xead2_30c7_19d9_d752,
        ),
        (
            supply,
            "export async function listAcceptedOfferBatchInputs",
            "\n}\n",
            0xa2e4_04cb_d6d5_aeb4,
        ),
        (
            include_str!("../../../../read-model/queries.ts"),
            "export async function listOrderedAcceptedOffers",
            "\n}\n",
            0x9901_9556_1c76_11ce,
        ),
        (
            include_str!("../../../../api/purchase-limits.ts"),
            "",
            "\nexport async function assertPlanPurchaseLimits",
            0x917a_fd27_c67b_afd3,
        ),
        (
            capacity,
            "export async function loadSellerOrderCapacityCap",
            "\n}\n",
            0xea87_71b7_ffd1_4346,
        ),
        (
            capacity,
            "async function recordOpenOrders",
            "\n}\n",
            0xc3ff_8f1f_dbf1_cc74,
        ),
        (
            include_str!("../../../../api/order-grouping.ts"),
            "export function orderAddressKey",
            "\n}\n",
            0x8d89_45db_49ab_38ee,
        ),
        (
            capacity,
            "export async function claimSellerOrderCapacity",
            "\n}\n",
            0xba96_769e_59b9_fdaa,
        ),
        (
            runtime,
            "const zeroTaxQuoteResolver",
            "\n};\n",
            0xca19_ac4d_869c_08d5,
        ),
        (
            runtime,
            "function planShippingAllowanceBps",
            "\n}\n",
            0x70ee_a93c_6cbe_d4ba,
        ),
        (
            runtime,
            "function quotePlan",
            "\nasync function buildDemandOptions",
            0x5628_a9c1_671f_0122,
        ),
        (
            runtime,
            "  const createOrdersFromPlan = async (",
            "  return {\n    evidenceWindowSources",
            0x5ceb_05f4_0c92_6d53,
        ),
        (
            units_claimed,
            "export async function storeListingQuantityClaims",
            "\n}\n",
            0xd5c1_de1d_ea71_2973,
        ),
        (
            units_claimed,
            "function claimsForOrders",
            "\n}\n",
            0xf5b1_348f_713c_cb1f,
        ),
        (
            units_claimed,
            "export async function moveOfferListingQuantitiesToOrders",
            "\n}\n",
            0x0bd5_b0a0_dc9a_5a62,
        ),
        (
            policies,
            "",
            "const orderPaymentDeadlines",
            0x1018_f659_7eba_80ac,
        ),
        (
            policies,
            "export const defaultShippingQuotePolicy",
            "",
            0xcf4b_4f02_fe70_93b1,
        ),
        (common, "", "", 0x3bff_d886_2bdc_1050),
        (
            domain,
            "function normalizeOrderLines",
            "\nfunction updateReservationRequest",
            0xaadb_ad9c_e083_a94b,
        ),
        (
            domain,
            "    case \"CreateOrder\": {",
            "    case \"RecordReservationConfirmed\": {",
            0x74d4_5c25_541c_e5b1,
        ),
        (
            include_str!("../../../../domain/shipping-rates.ts"),
            "",
            "",
            0xf03d_d7f0_d0ec_6cb1,
        ),
        (
            include_str!("../../../../../postage-policies/read-model/queries.ts"),
            "export async function getActivePostagePolicy",
            "\n}\n",
            0x7119_58fa_dc41_423d,
        ),
        (
            include_str!("../../../../../postage-policies/api/runtime.ts"),
            "export async function getActivePolicy",
            "\n}\n",
            0xaa9d_6afb_7194_a4b9,
        ),
        (
            include_str!("../../../../../../../../contracts/primitives/money.ts"),
            "",
            "",
            0xb2c7_50b5_4777_6ecb,
        ),
        (
            include_str!("../../../../../../../../contracts/primitives/address-snapshot.ts"),
            "",
            "",
            0xac8a_4792_f8c6_b977,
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
            (hash != *pin).then(|| format!("{from}|{to} {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
    let projection = include_str!("../../../supply/supply-projection.ts").replace('\r', "");
    assert!(projection.contains(&format!("`{UPSERT_SQL}`")));
    // Both sides of the batch lock take it the same way.
    let lock =
        format!("db.query(\"{BATCH_LOCK_SQL}\", [\n    `{BATCH_LOCK_KEY}${{acceptanceBatchId}}`,");
    assert!(unfinished.replace('\r', "").contains(&lock));
    let supply = supply.replace('\r', "");
    assert!(supply.contains(&format!("`{EXPLAIN_SQL}`")));
    let own = include_str!("lib.rs");
    let explained = supply.split_once("function explainUnavailableCommittedListing");
    let mut reasons = 0;
    for reason in explained.unwrap().1.split("return \"").skip(1) {
        let reason = reason.split_once('"').unwrap().0;
        assert!(own.contains(&format!("\"{reason}\"")), "{reason}");
        reasons += 1;
    }
    assert_eq!(reasons, 3);
    assert!(runtime.contains(&format!("${{params.listingId}} {NOT_ENOUGH}.`")));
    assert!(index.contains(&format!("${{listingId}} {NOT_AVAILABLE}.`")));
    // And both read the count of an ended batch the same way.
    let ended = format!(
        "db.query<{{ offer_count: number }}>(\n    `{ENDED_SQL}`,\n    [endedOfferBatchKey(sellerAccountId, acceptanceBatchId)],"
    );
    assert!(unfinished.replace('\r', "").contains(&ended));
    assert!(unfinished.contains("return `${sellerAccountId}/${acceptanceBatchId}`;"));
    assert_eq!(ended_key("acc_s", "bat_1"), "acc_s/bat_1");
    let pages = include_str!("../../../../read-model/queries.ts").replace('\r', "");
    assert!(pages.contains(&format!("`{ORDERED_SQL}`,\n    [offerIds],")));
}

#[cfg(feature = "native-postgres")]
#[test]
fn units_are_moved_as_the_incumbent_moves_them() {
    let incumbent = include_str!("../../../../api/listing-quantity-claims.ts").replace('\r', "");
    for sql in [postgres::END_UNITS_SQL, postgres::STORE_UNITS_SQL] {
        assert!(incumbent.contains(&format!("`{sql}`")));
    }
    let minutes = format!("LISTING_QUANTITY_CLAIM_MINUTES = {UNITS_CLAIM_MINUTES};");
    assert!(incumbent.contains(&minutes));
}

#[test]
fn an_end_reads_and_marks_what_the_incumbent_does() {
    // The statements are the incumbent's, whatever its indentation.
    let plain = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let incumbent = plain(include_str!("../../unfinished-offer-batch.ts"));
    for (sql, bound) in [
        (ended::RECORDED_SQL, "[acceptanceBatchId, sellerAccountId]"),
        (
            ended::END_SQL,
            "[endedOfferBatchKey(sellerAccountId, acceptanceBatchId), offerCount, event.timing.recordedAt]",
        ),
    ] {
        let sql = format!("`{}`, {bound}", plain(sql));
        assert!(incumbent.contains(&sql), "{sql}");
    }
}

/// A confirmed sale whose summary is this.
fn confirmed(summary: Value) -> Fact {
    Fact {
        kind: ended::CONFIRMED.into(),
        stream: "checkout.sell-list-acc_s".into(),
        ..fact(json!({"sellerAccountId": "acc_s", "handoffSummary": summary}))
    }
}

fn end(batch: &str, offers: &[&str]) -> End {
    End {
        batch: batch.into(),
        seller: "acc_s".into(),
        offers: offers.iter().map(|offer| (*offer).to_owned()).collect(),
    }
}

#[test]
fn a_sale_ends_the_batches_its_outcomes_name_in_order() {
    let outcomes = |outcomes: Value| ends(&confirmed(json!({"lineOutcomes": outcomes})));
    let named = |batch: Value, offers: Value| json!({"references": {"unfinishedOfferBatchId": batch, "offerIds": offers}});
    assert_eq!(
        outcomes(json!([
            named(json!("bat_1"), json!(["ofr_1", "ofr_1"])),
            named(json!("bat_2"), json!(["ofr_2"])),
        ])),
        Ok(vec![
            Ok(end("bat_1", &["ofr_1", "ofr_1"])),
            Ok(end("bat_2", &["ofr_2"])),
        ])
    );
    // What names no batch, or no offer, ends nothing.
    for outcome in [
        json!({}),
        json!(1),
        json!("text"),
        json!([]),
        json!({"references": null}),
        json!({"references": "text"}),
        json!({"references": {"offerIds": ["ofr_1"]}}),
        json!({"references": {"unfinishedOfferBatchId": "bat_1"}}),
        named(json!(null), json!(["ofr_1"])),
        named(json!(""), json!(["ofr_1"])),
        named(json!(0), json!(["ofr_1"])),
        named(json!(false), json!(["ofr_1"])),
        named(json!("bat_1"), json!(null)),
        named(json!("bat_1"), json!([])),
        named(json!("bat_1"), json!("")),
        named(json!(7), json!([])),
    ] {
        assert_eq!(outcomes(json!([outcome])), Ok(vec![]), "{outcome}");
    }
    for summary in [
        json!(null),
        json!(1),
        json!("text"),
        json!([]),
        json!({}),
        json!({"lineOutcomes": null}),
        json!({"lineOutcomes": []}),
        json!({"lineOutcomes": "text"}),
    ] {
        assert_eq!(ends(&confirmed(summary.clone())), Ok(vec![]), "{summary}");
    }
    assert_eq!(ends(&fact(accepted())), Ok(vec![]));
    let bare = Fact {
        payload: json!({}),
        ..confirmed(json!(null))
    };
    assert_eq!(ends(&bare), Ok(vec![]));
    let not_an_object = Fact {
        payload: json!([]),
        ..confirmed(json!(null))
    };
    assert_eq!(ends(&not_an_object), Err(Stop::Data));
}

#[test]
fn an_outcome_that_cannot_be_read_stops_the_sale_only_when_it_is_reached() {
    let outcomes = |outcomes: Value| ends(&confirmed(json!({"lineOutcomes": outcomes})));
    for poison in [json!(1), json!(true), json!({})] {
        assert_eq!(outcomes(poison.clone()), Err(Stop::Poison), "{poison}");
    }
    let good = json!({"references": {"unfinishedOfferBatchId": "bat_1", "offerIds": ["ofr_1"]}});
    assert_eq!(
        outcomes(json!([good, null])),
        Ok(vec![Ok(end("bat_1", &["ofr_1"])), Err(Stop::Poison)])
    );
    // Read as JavaScript would these end a batch of another name or count.
    for (batch, offers) in [
        (json!(7), json!(["ofr_1"])),
        (json!({}), json!(["ofr_1"])),
        (json!("bat_1"), json!([7])),
        (json!("bat_1"), json!([null])),
        (json!("bat_1"), json!("ofr_1")),
        (json!("bat_1"), json!({})),
        (json!("bat_1"), json!(1)),
    ] {
        let outcome = json!({"references": {"unfinishedOfferBatchId": batch, "offerIds": offers}});
        assert_eq!(
            outcomes(json!([outcome])),
            Ok(vec![Err(Stop::Shape)]),
            "{outcome}"
        );
    }
    // The seller is read once an outcome names a batch.
    let unsold = |outcomes: Value| {
        let sale = confirmed(json!({"lineOutcomes": outcomes}));
        ends(&Fact {
            payload: without(sale.payload.clone(), "sellerAccountId"),
            ..sale
        })
    };
    assert_eq!(unsold(json!([{}])), Ok(vec![]));
    assert_eq!(unsold(json!([good])), Ok(vec![Err(Stop::Shape)]));
}

#[test]
fn an_end_counts_the_offers_that_can_be_ordered() {
    let recorded = |offer: &str, size: Option<i32>, orderable: bool| Recorded {
        offer: offer.into(),
        size,
        orderable,
    };
    let dollars = |offer: &str| recorded(offer, Some(3), true);
    let euros = |offer: &str| recorded(offer, Some(3), false);
    let ending = |count, complete: &[i32]| {
        let complete = complete.to_vec();
        Some(Ending { count, complete })
    };
    let two = end("bat_1", &["ofr_1", "ofr_2", "ofr_1"]);
    assert_eq!(two.ending(&[]), ending(2, &[]));
    assert_eq!(two.ending(&[dollars("ofr_1")]), ending(2, &[]));
    let both = [dollars("ofr_1"), dollars("ofr_2")];
    assert_eq!(two.ending(&both), ending(2, &[3]));
    // An offer it did not name counts among those that are here.
    let other = [dollars("ofr_1"), dollars("ofr_3")];
    assert_eq!(two.ending(&other), ending(2, &[3]));
    // A named offer in another currency is not counted, nor waited for.
    let mixed = [dollars("ofr_1"), euros("ofr_2")];
    assert_eq!(two.ending(&mixed), ending(1, &[3]));
    assert_eq!(two.ending(&[euros("ofr_2")]), ending(1, &[]));
    let none = [euros("ofr_1"), euros("ofr_2")];
    assert_eq!(two.ending(&none), ending(0, &[]));
    assert_eq!(end("bat_1", &["ofr_2"]).ending(&mixed), ending(0, &[3]));
    // A batch that holds as many offers as its size was ordered already. An
    // offer without a size is one of its own.
    for size in [None, Some(0), Some(1)] {
        assert_eq!(two.ending(&[recorded("ofr_1", size, true)]), None);
    }
    let foreign = [recorded("ofr_1", Some(1), false)];
    assert_eq!(two.ending(&foreign), ending(1, &[]));
}

#[test]
fn an_end_orders_each_size_under_its_id_by_itself() {
    let recorded = |offer: &str, size: i32| Recorded {
        offer: offer.into(),
        size: Some(size),
        orderable: true,
    };
    let ending = |offers: &[(&str, i32)]| {
        let offers = offers.iter().map(|(name, size)| recorded(name, *size));
        end("bat_1", &["ofr_1", "ofr_2"]).ending(&offers.collect::<Vec<_>>())
    };
    let complete = |complete: &[i32]| {
        let complete = complete.to_vec();
        Some(Ending { count: 2, complete })
    };
    // Offers that name different sizes are not counted together.
    assert_eq!(ending(&[("ofr_1", 3), ("ofr_2", 4)]), complete(&[]));
    // A whole batch counts only when it holds an offer of this sale.
    let single = [("ofr_9", 1), ("ofr_1", 3), ("ofr_2", 3)];
    assert_eq!(ending(&single), complete(&[3]));
    assert_eq!(ending(&[("ofr_1", 1), ("ofr_2", 3)]), None);
    // Every other one that holds enough is ordered, the first read first.
    let several = [
        ("ofr_1", 4),
        ("ofr_7", 3),
        ("ofr_5", 5),
        ("ofr_8", 3),
        ("ofr_2", 4),
    ];
    assert_eq!(ending(&several), complete(&[4, 3]));
}

#[test]
fn the_row_binds_what_the_incumbent_binds() {
    let bound = |payload: Value| accept(&fact(payload)).unwrap().unwrap().0.values;
    let bind = |payload: Value, at: usize| bound(payload)[at - 1].clone();
    let text = |value: &str| Some(value.to_owned());
    let all = bound(accepted());
    assert_eq!(all.len(), 36);
    assert_eq!(all[0], text("ofr_1"));
    assert_eq!(all[9], None);
    assert_eq!(all[10], text(r#"[{"dimensionId":"d","optionId":"o"}]"#));
    assert_eq!(all[14], text("4"));
    assert_eq!(all[28], text(r#"{"photos":[]}"#));
    assert_eq!(all[34], text(AT));
    assert_eq!(all[35], text("3"));
    for (at, name, fallback) in [
        (11, "selectedOptions", text("[]")),
        (14, "priceCurrencyCode", None),
        (16, "marketplaceSalesFeePercentageBps", text("0")),
        (17, "marketplaceSalesFeeFixedAmount", text("0.50")),
        (18, "marketplaceSalesFeeCapAmount", None),
        (21, "shippingAllowancePercentageBps", text("500")),
        (29, "listingEvidenceSnapshot", None),
        (33, "acceptanceBatchId", None),
        (34, "acceptanceBatchSize", None),
        (36, "inventoryItemVersion", None),
    ] {
        assert_eq!(bind(without(accepted(), name), at), fallback, "{name}");
    }
    // Only a member that is there can be stringified as null.
    let null = json!({"listingEvidenceSnapshot": null, "selectedOptions": null});
    assert_eq!(bind(with(accepted(), null.clone()), 29), text("null"));
    assert_eq!(bind(with(accepted(), null), 11), text("[]"));
}

#[test]
fn whichever_of_the_end_and_the_last_acceptance_comes_last_orders_the_batch() {
    // A batch whose sale has not ended waits for its size.
    assert_eq!(turn(1, None, 2.0), Turn::Wait);
    assert_eq!(turn(2, None, 2.0), Turn::Order);
    // An offer beyond the size is ordered alone.
    assert_eq!(turn(3, None, 2.0), Turn::Alone);
    assert_eq!(turn(1, None, 1.0), Turn::Order);
    assert_eq!(turn(2, None, 1.0), Turn::Alone);
    // An ended batch is ordered with the count its end recorded, unless its
    // own size is smaller, and an offer beyond that alone.
    assert_eq!(turn(1, Some(2), 3.0), Turn::Wait);
    assert_eq!(turn(2, Some(2), 3.0), Turn::Order);
    assert_eq!(turn(3, Some(2), 3.0), Turn::Alone);
    assert_eq!(turn(1, Some(2), 1.0), Turn::Order);
    assert_eq!(turn(2, Some(2), 1.0), Turn::Alone);
    // An end that counted no offer in dollars, and a size of none, leave every
    // offer alone.
    assert_eq!(turn(1, Some(0), 2.0), Turn::Alone);
    assert_eq!(turn(1, None, 0.0), Turn::Alone);
}

#[test]
fn a_fact_is_ordered_alone_or_with_its_batch() {
    let next = |payload: Value| accept(&fact(payload)).map(|accepted| accepted.unwrap().1);
    let alone = |version| Alone {
        id: "ofr_1".into(),
        recorded_ms: 1_796_083_200_000,
        supply: Supply {
            listing: "lst_1".into(),
            item: "itm_1".into(),
            version,
        },
    };
    assert_eq!(next(accepted()), Ok(Next::Offer(alone(Some(3)))));
    let unversioned = without(accepted(), "inventoryItemVersion");
    assert_eq!(next(unversioned), Ok(Next::Offer(alone(None))));
    let batch = |id: Value, size: Value| {
        let batch = json!({"acceptanceBatchId": id, "acceptanceBatchSize": size});
        next(with(accepted(), batch))
    };
    assert_eq!(batch(json!(""), json!(2)), Ok(Next::Offer(alone(Some(3)))));
    let named = |size| OfferBatch {
        id: "bat_1".into(),
        seller: "acc_s".into(),
        size,
    };
    // An offer that names no size is a batch of its own.
    for (size, expected) in [(json!(2), 2.0), (json!(null), 1.0)] {
        assert_eq!(
            batch(json!("bat_1"), size),
            Ok(Next::Batch {
                batch: named(expected),
                alone: Ok(alone(Some(3))),
            })
        );
    }
    // How a batch's offer would be ordered alone is read only when its batch
    // was ordered without it, so one it cannot be read as waits until then.
    let unnamed = with(
        accepted(),
        json!({"acceptanceBatchId": "bat_1", "offerId": 7}),
    );
    assert_eq!(
        next(unnamed),
        Ok(Next::Batch {
            batch: named(1.0),
            alone: Err(Stop::Shape),
        })
    );
    // Whose batch it is is not.
    let unsold = with(
        accepted(),
        json!({"acceptanceBatchId": "bat_1", "sellerAccountId": 7}),
    );
    assert_eq!(next(unsold), Err(Stop::Shape));
    for currency in [json!("EUR"), json!(null)] {
        let foreign = with(accepted(), json!({"priceCurrencyCode": currency}));
        assert_eq!(next(foreign), Ok(Next::Kept));
    }
    // The version is checked before the currency.
    for version in [json!(null), json!(0), json!(1.5), json!("3")] {
        let odd = json!({"inventoryItemVersion": version, "priceCurrencyCode": "EUR"});
        assert_eq!(next(with(accepted(), odd)), Err(Stop::Poison));
    }
    assert_eq!(next(json!([])), Err(Stop::Data));
    let other = Fact {
        kind: "marketplace.offer.expired".into(),
        ..fact(json!([]))
    };
    assert_eq!(accept(&other), Ok(None));
}

#[test]
fn the_offer_is_priced_as_it_was_accepted() {
    let line = priced(json!({}), json!({})).unwrap();
    assert_eq!(line.total.to_string(), "20.00");
    assert_eq!(line.fee_total.to_string(), "1.00");
    assert_eq!(line.net_total.to_string(), "19.00");
    assert_eq!(line.allowance_bps, 1000);
    assert_eq!(
        Value::Object(line.described),
        json!({
            "listingId": "lst_1", "inventoryItemId": "itm_1", "catalogItemId": "cat_1",
            "productId": "cat_1::d:o", "itemTitle": "Card", "itemSubtitle": null,
            "selectedOptions": [{"dimensionId": "d", "optionId": "o"}],
            "productSummary": "Raw", "gradedCard": null,
            "listingEvidenceSnapshot": {"photos": []},
        })
    );
    // A fact with no share of its own leaves the listing's.
    let share = Offer::read(
        without(accepted(), "shippingAllowancePercentageBps")
            .as_object()
            .unwrap(),
    );
    let share = share.unwrap();
    let from = |listed: Value| price(&share, &listing(listed).unwrap(), Usage::default(), true);
    assert_eq!(from(json!({})).unwrap().allowance_bps, 500);
    // Only then is the listing's share checked.
    let over = json!({"shippingAllowancePercentageBps": 12000});
    assert_eq!(from(over.clone()), Err(Stop::Poison));
    assert_eq!(priced(json!({}), over).unwrap().allowance_bps, 1000);
    // The cap decides the fee once the share passes it.
    let capped = json!({"marketplaceSalesFeeCapAmount": "0.20",
        "marketplaceSalesFeeUnitAmount": "0.20"});
    assert_eq!(
        priced(capped, json!({})).unwrap().net_unit.to_string(),
        "9.80"
    );
}

#[test]
fn an_offer_the_incumbent_refuses_quarantines() {
    for refused in [
        json!({"sellerAccountId": "acc_x"}),
        json!({"inventoryItemId": "itm_x"}),
        json!({"catalogItemId": "cat_x"}),
        json!({"productId": "cat_x"}),
        json!({"quantityRequested": 0}),
        json!({"quantityRequested": 1.5}),
        json!({"priceAmount": "0.00"}),
        json!({"priceAmount": 10}),
        json!({"marketplaceSalesFeeUnitAmount": "0.51"}),
        json!({"marketplaceSalesFeeCapAmount": "0.00"}),
        json!({"marketplaceSalesFeePercentageBps": 10_001}),
        json!({"sellerNetUnitAmount": null}),
        json!({"selectedOptions": null}),
        json!({"shippingDestinationSnapshot": null}),
    ] {
        assert_eq!(
            priced(refused.clone(), json!({})),
            Err(Stop::Poison),
            "{refused}"
        );
    }
    for refused in [
        json!({"itemTitle": " "}),
        json!({"shipFromAddress": null}),
        json!({"shipFromAddress": {"name": "Shop"}}),
        json!({"selectedOptions": [{"dimensionId": "d", "optionId": "a"},
            {"dimensionId": " d ", "optionId": "b"}]}),
    ] {
        assert_eq!(
            priced(json!({}), refused.clone()),
            Err(Stop::Poison),
            "{refused}"
        );
    }
}

#[test]
fn a_listing_that_cannot_be_ordered_says_why() {
    for ((item, terms, usd), reason) in [
        ((false, false, false), "is not available in Ordering"),
        ((true, false, false), "has no fee terms in Ordering"),
        ((true, true, false), "is not priced in US dollars"),
        ((true, true, true), "is not available in Ordering"),
    ] {
        assert_eq!(explain(item, terms, usd), reason);
    }
    // Too little is said only of the listing the offer was accepted on, and
    // only of what its limits leave the buyer.
    let short = |offered: Value, limit: Value| {
        let listing = listing(json!({"unheldQuantity": 0, "maxUnitsPerOrder": limit})).unwrap();
        listing.short(&offer(offered).unwrap(), Usage::default())
    };
    assert!(!short(json!({"quantityRequested": 500}), json!(null)));
    assert!(!short(json!({"quantityRequested": 4}), json!(4)));
    assert!(short(json!({"quantityRequested": 5}), json!(4)));
    assert!(!short(
        json!({"quantityRequested": 5, "productId": "cat_x"}),
        json!(4)
    ));
    let unread = with(listed(), json!({"unheldQuantity": null}));
    assert_eq!(Listing::read(unread.as_object().unwrap()), Err(Stop::Shape));
}

#[test]
fn stock_is_counted_down_over_a_batch() {
    let mut stock = Stock::default();
    let mut take = |item: &str, quantity: i64, unheld: i64| {
        let named = json!({"inventoryItemId": item, "quantityRequested": quantity});
        let row = json!({"inventoryItemId": item, "unheldQuantity": unheld});
        stock.take(&offer(named).unwrap(), &listing(row).unwrap())
    };
    assert!(take("itm_1", 2, 3));
    // One that does not fit takes nothing, so a smaller one after it still may.
    assert!(!take("itm_1", 2, 3));
    assert!(take("itm_1", 1, 3));
    // What the first offer of an item found counts, whatever a later one finds.
    assert!(!take("itm_1", 1, 9));
    assert!(take("itm_2", 1, 1));
    assert!(!take("itm_3", 1, 0));
}

/// An offer whose stock looks gone is ordered with whatever its listing has.
#[test]
fn an_offer_without_stock_is_ordered_by_itself() {
    let line = |id: &str, listing_id: &str, in_stock: bool| {
        let offered = offer(json!({"offerId": id, "listingId": listing_id})).unwrap();
        let listing = listing(json!({"unheldQuantity": 0})).unwrap();
        price(&offered, &listing, Usage::default(), in_stock).unwrap()
    };
    let [group] = &groups(vec![
        line("ofr_1", "lst_1", true),
        line("ofr_2", "lst_1", false),
        line("ofr_3", "lst_1", true),
        line("ofr_4", "lst_2", true),
        line("ofr_5", "lst_2", false),
    ])[..] else {
        panic!("one group");
    };
    let sizes: Vec<_> = group.drafts.iter().map(|draft| draft.lines.len()).collect();
    assert_eq!(sizes, [3, 1, 1]);
    let minted: Vec<_> = group
        .drafts
        .iter()
        .enumerate()
        .map(|(at, draft)| Ids {
            order: format!("ord_{at}"),
            ..ids(draft)
        })
        .collect();
    let taken = |order: &str, listing: &str, count| Units {
        order: order.into(),
        seller: "acc_s".into(),
        listing: listing.into(),
        count,
    };
    // An order's units of one listing are added up.
    assert_eq!(
        units(group, &minted).unwrap(),
        [
            taken("ord_0", "lst_1", 4),
            taken("ord_0", "lst_2", 2),
            taken("ord_1", "lst_1", 2),
            taken("ord_2", "lst_2", 2),
        ]
    );
}

#[test]
fn a_limit_leaves_what_the_buyer_has_not_bought() {
    let day = |units| json!({"maxUnitsPerDay": units});
    let allowed = |limits: Value, used: Usage| {
        let listing = listing(limits).unwrap();
        assert!(listing.limited());
        price(&offer(json!({})).unwrap(), &listing, used, true).is_ok()
    };
    let used = |day, customer| Usage { day, customer };
    assert!(!listing(json!({})).unwrap().limited());
    assert!(allowed(day(3), used(1, 9)));
    assert!(!allowed(day(3), used(2, 0)));
    assert!(!allowed(day(3), used(9, 9)));
    let customer = json!({"maxUnitsPerCustomerAccount": 3});
    assert!(allowed(customer.clone(), used(9, 1)));
    assert!(!allowed(customer, used(0, 2)));
    let order = |units| json!({"maxUnitsPerOrder": units});
    assert!(allowed(order(2), used(9, 9)));
    assert!(!allowed(order(1), used(0, 0)));
}

#[test]
fn options_are_sorted_as_the_incumbent_sorts_them() {
    let sorted = |dimensions: &[&str]| {
        let options: Vec<_> = dimensions
            .iter()
            .map(|dimension| json!({"dimensionId": dimension, "optionId": " o "}))
            .collect();
        priced(json!({}), json!({"selectedOptions": options})).map(|line| {
            let options = line.described["selectedOptions"].as_array().unwrap();
            let names = options.iter().map(|o| o["dimensionId"].as_str().unwrap());
            names.collect::<Vec<_>>().join(" ")
        })
    };
    assert_eq!(
        sorted(&["dim_b", "dim-a", "Dim_a", "dim_a", "dim", "dim_10", "dim_2"]).unwrap(),
        "dim dim_10 dim_2 dim_a Dim_a dim_b dim-a"
    );
    assert_eq!(sorted(&["b", " ", "a"]).unwrap(), "a b");
    // One entry is never compared, so its characters do not matter.
    assert_eq!(sorted(&["\u{e9}"]).unwrap(), "\u{e9}");
    assert_eq!(sorted(&["\u{e9}", "a"]), Err(Stop::Shape));
    let kept = priced(json!({}), json!({"selectedOptions": {}})).unwrap();
    assert_eq!(kept.described["selectedOptions"], json!([]));
    let untyped = json!({"selectedOptions": [{"dimensionId": 1, "optionId": "o"}]});
    assert_eq!(priced(json!({}), untyped), Err(Stop::Poison));
}

#[test]
fn a_graded_card_needs_its_company_and_grade() {
    let graded = |card: Value| {
        priced(json!({}), json!({"gradedCard": card}))
            .map(|line| line.described["gradedCard"].clone())
    };
    assert_eq!(
        graded(json!({"gradingCompany": " PSA ", "grade": 10, "certificationNumber": " 1 "})),
        Ok(json!({"gradingCompany": "PSA", "grade": "10", "certificationNumber": "1"}))
    );
    assert_eq!(
        graded(json!({"gradingCompany": "PSA", "grade": "9.5"})),
        Ok(json!({"gradingCompany": "PSA", "grade": "9.5", "certificationNumber": null}))
    );
    for bare in [json!({}), json!([]), json!({"gradingCompany": "PSA"})] {
        assert_eq!(graded(bare), Ok(Value::Null));
    }
    let nested = json!({"gradingCompany": {}, "grade": "9"});
    assert_eq!(graded(nested), Err(Stop::Shape));
}

#[test]
fn offers_are_grouped_by_buyer_then_seller_and_origin() {
    let line = |buyer: &str, city: &str, seller: &str, origin: &str| Priced {
        buyer: buyer.into(),
        destination: address::normalize(&with(destination(), json!({"city": city}))).unwrap(),
        seller: seller.into(),
        origin: address::normalize(&with(destination(), json!({"city": origin}))).unwrap(),
        ..priced(json!({}), json!({})).unwrap()
    };
    let grouped = groups(vec![
        line("b1", "Troy", "s1", "Rome"),
        line("b1", "Troy", "s2", "Rome"),
        line("b1", "Utica", "s1", "Rome"),
        line("b1", "Troy", "s1", "Rome"),
        line("b1", "Troy", "s1", "Elmira"),
        line("b2", "Troy", "s1", "Rome"),
    ]);
    let sizes: Vec<_> = grouped
        .iter()
        .map(|group| {
            let drafts = group.drafts.iter();
            let drafts = drafts.map(|draft| (draft.seller.as_str(), draft.lines.len()));
            (group.buyer.as_str(), drafts.collect::<Vec<_>>())
        })
        .collect();
    assert_eq!(
        sizes,
        [
            ("b1", vec![("s1", 2), ("s2", 1), ("s1", 1)]),
            ("b1", vec![("s1", 1)]),
            ("b2", vec![("s1", 1)]),
        ]
    );
}

#[test]
fn an_order_records_its_amounts_and_its_terms() {
    let [group] = &groups(vec![priced(json!({}), json!({})).unwrap()])[..] else {
        panic!("one group");
    };
    let [created, amounts] = ordered(group).unwrap();
    // The allowance is 2.00: 0.20 of protection, then the 1.49 postage.
    for (name, value) in [
        ("orderId", json!("ord_1")),
        ("sourceType", json!("offer-acceptance")),
        ("sourceReferenceId", json!("ofr_1")),
        ("itemSubtotalAmount", json!("20.00")),
        ("shippingBaseAmount", json!("1.49")),
        ("shippingAllowanceAmount", json!("1.49")),
        ("shippingOverageAmount", json!("0.00")),
        ("protectionAmount", json!("0.20")),
        ("protectionAllowanceAmount", json!("0.20")),
        ("shippingChargeAmount", json!("0.00")),
        ("totalAmount", json!("20.00")),
        ("salesTaxAmount", json!("0.00")),
        ("authenticityPlanSnapshot", json!(null)),
    ] {
        assert_eq!(created[name], value, "{name}");
    }
    assert_eq!(created["taxSnapshot"]["jurisdictionState"], "NY");
    assert_eq!(created["taxSnapshot"]["quotedAt"], AT);
    let terms = &created["commercialTermsSnapshot"];
    assert_eq!(terms["sellerNetAmount"], "19.00");
    assert_eq!(terms["sellerPayoutAmount"], "18.80");
    assert_eq!(terms["termsScheduleId"], "sch_1");
    assert_eq!(terms["termsAgreementId"], Value::Null);
    assert_eq!(terms["marketplaceSalesFeeLines"][0]["lineId"], "oli_1");
    assert_eq!(created["lines"][0]["lineTotalAmount"], "20.00");
    assert_eq!(
        created["reservationRequests"],
        json!([{"reservationRequestId": "rsv_1", "inventoryItemId": "itm_1",
            "sellerAccountId": "acc_s", "quantity": 2, "holdId": null}])
    );
    assert_eq!(
        amounts,
        json!({"orderId": "ord_1", "lineItems": [{"lineId": "oli_1", "amount": "20.00"}]})
    );
}

#[test]
fn an_order_of_a_checkout_says_how_it_ships_and_what_it_holds() {
    let [group] = &groups(vec![priced(json!({}), json!({})).unwrap()])[..] else {
        panic!("one group");
    };
    let draft = &group.drafts[0];
    let snapshot = json!({"payer": "buyer"});
    let terms = Terms {
        source_type: "cart-checkout",
        option: "priority",
        authenticity: Some(Authenticity {
            fee: Cents::new(800).unwrap(),
            snapshot: snapshot.clone(),
        }),
        ..terms()
    };
    let mut ids = ids(draft);
    ids.reservations[0].hold = Some("hld_1".into());
    let [created, _] = events(group, draft, &ids, &terms).unwrap();
    assert_eq!(created["sourceType"], "cart-checkout");
    assert_eq!(created["shippingOption"], "priority");
    // The allowance of 2.00 pays 0.20 of protection and 1.80 of the parcel.
    assert_eq!(created["shippingBaseAmount"], "9.99");
    assert_eq!(created["shippingChargeAmount"], "8.19");
    assert_eq!(created["totalAmount"], "36.19");
    assert_eq!(created["authenticityPlanSnapshot"], snapshot);
    assert_eq!(created["reservationRequests"][0]["holdId"], "hld_1");
}

#[test]
fn merged_offers_share_one_package_and_the_lowest_share() {
    let first = priced(json!({}), json!({})).unwrap();
    let second = priced(
        json!({"shippingAllowancePercentageBps": 0, "termsScheduleId": "sch_2",
            "termsResolvedAt": "2026-12-02T00:00:00.000Z"}),
        json!({}),
    )
    .unwrap();
    let grouped = groups(vec![first, second]);
    let [created, amounts] = ordered(&grouped[0]).unwrap();
    assert_eq!(created["itemSubtotalAmount"], "40.00");
    // One letter for both, and no allowance to pay it or the protection.
    assert_eq!(created["shippingChargeAmount"], "1.89");
    assert_eq!(created["totalAmount"], "41.89");
    let terms = &created["commercialTermsSnapshot"];
    assert_eq!(terms["shippingAllowancePercentageBps"], 0);
    assert_eq!(terms["termsScheduleId"], Value::Null);
    // Terms resolved at two times are recorded at the order's.
    assert_eq!(terms["termsResolvedAt"], AT);
    assert_eq!(amounts["lineItems"].as_array().unwrap().len(), 2);
}

#[test]
fn an_order_the_command_refuses_quarantines() {
    let refused = |line: Priced| ordered(&groups(vec![line])[0]);
    let unmeasured = priced(json!({}), json!({"productMeasureSnapshot": null})).unwrap();
    assert_eq!(refused(unmeasured), Err(Stop::Poison));
    let own = json!({"sellerAccountId": "acc_b"});
    assert_eq!(
        refused(priced(own.clone(), own).unwrap()),
        Err(Stop::Poison)
    );
    let huge = json!({"quantityRequested": 2, "priceAmount": "9999999999.99",
        "marketplaceSalesFeePercentageBps": 0, "marketplaceSalesFeeUnitAmount": "0.00"});
    assert_eq!(priced(huge, json!({})), Err(Stop::Poison));
    assert_eq!(Cents::default().to_string(), "0.00");
}

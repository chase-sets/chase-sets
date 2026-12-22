use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const CONTRACT: &str = include_str!("../../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../../context.json");

const MEMBERS: [(Replay, &[&str], u32); 6] = [
    (ORDERING, &ORDERING_EVENT_TYPES, ORDERING_ORDER),
    (FULFILLMENT, &FULFILLMENT_EVENT_TYPES, FULFILLMENT_ORDER),
    (IDENTITY, &IDENTITY_EVENT_TYPES, IDENTITY_ORDER),
    (PAYMENTS, &PAYMENTS_EVENT_TYPES, PAYMENTS_ORDER),
    (AUTHENTICITY, &AUTHENTICITY_EVENT_TYPES, AUTHENTICITY_ORDER),
    (SETTLEMENT, &SETTLEMENT_EVENT_TYPES, SETTLEMENT_ORDER),
];

fn on(stream: &str, kind: &str, payload: Value) -> Step {
    plan(&Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    })
    .unwrap()
}

fn step(kind: &str, payload: Value) -> Step {
    on("identity.account-acc_1", kind, payload)
}

/// The planned statements, each with its values ("NULL" for SQL NULL).
fn ran(kind: &str, payload: Value) -> Vec<(&'static str, Vec<String>)> {
    let Step::Run(statements) = step(kind, payload.clone()) else {
        panic!("{kind} {payload} did not run");
    };
    statements
        .into_iter()
        .map(|s| {
            let values = s.values.into_iter();
            (s.sql, values.map(|v| v.unwrap_or("NULL".into())).collect())
        })
        .collect()
}

fn bound(values: &[&str]) -> Vec<String> {
    values.iter().map(|v| (*v).to_owned()).collect()
}

/// The replays are the incumbent subscriptions as Pricing's worker graph
/// declares them, so a change there fails here.
#[test]
fn replays_all_six_incumbent_subscriptions_in_manifest_order() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    for (replay, events, order) in MEMBERS {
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
            format!("projection-group:pricing.{PROJECTION}")
        );
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{}:v{}", replay.source, replay.version)
        );
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(s["checkpointBatchSize"], json!(100));
        assert_eq!(replay.checkpoint_stride.get(), 100);
        assert_eq!(s["order"], json!(order));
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
        assert_eq!(s["eventTypes"], json!(events));
        assert_eq!(replay.event_types, events);
    }
    assert!(MEMBERS.windows(2).all(|pair| pair[0].2 < pair[1].2));
}

/// Pricing declares a replay-only group at revision 2 over the six tables,
/// required during bootstrap, and mounts Authenticity only when present.
#[test]
fn the_context_declares_the_group_reset_and_tables() {
    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let named = |list: &str| -> Vec<Value> {
        let all = manifest[list].as_array().unwrap().iter();
        all.filter(|g| g["projectionName"] == json!(PROJECTION))
            .cloned()
            .collect()
    };
    let groups = named("projectionGroups");
    let [group] = groups.as_slice() else {
        panic!("one market trades group");
    };
    assert_eq!(
        group["sourceContextNames"],
        json!(MEMBERS.map(|(replay, ..)| replay.source))
    );
    assert_eq!(group["optionalSourceContextNames"], json!(["authenticity"]));
    assert_eq!(group["projectionRevision"], json!(REVISION));
    assert_eq!(group["resetStrategy"], json!("replay-only"));
    assert_eq!(group["requiredDuringBootstrap"], json!(true));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    let subscriptions = named("eventSubscriptions");
    assert_eq!(subscriptions.len(), MEMBERS.len());
    for (s, (replay, events, order)) in subscriptions.iter().zip(MEMBERS) {
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["eventTypes"], json!(events));
        assert_eq!(s["order"], json!(order));
        // Each member registers only its own types from the handler maps.
        assert_eq!(s["filterToEventTypes"], json!(true));
        assert!(s.get("streamPrefixes").is_none());
        assert_eq!(
            s.get("sourceContextMount").is_some(),
            replay.source == "authenticity"
        );
    }
    let index = include_str!("../../../../../../index.ts");
    assert_eq!(index.matches(REGISTERED).count(), 1);
    for source in ["ordering", "fulfillment"] {
        let set = format!("          \"{source}.{PROJECTION}\": () => marketTradesHandlers,\n");
        assert_eq!(index.matches(&set).count(), 1, "{source}");
    }
}

const REGISTERED: &str = r#"          "fulfillment.pricing-market-trades-projection": () => marketTradesHandlers,
          "identity.pricing-market-trades-projection": () =>
            buildPricingMarketTradesIdentityIntegrityProjectionHandlers(services.db),
          "payments.pricing-market-trades-projection": () => ({
            ...marketTradesHandlers,
            ...buildPricingMarketTradesPaymentsIntegrityProjectionHandlers(services.db),
          }),
          "settlement.pricing-market-trades-projection": () =>
            buildPricingMarketTradesSettlementIntegrityProjectionHandlers(services.db),
          "authenticity.pricing-market-trades-projection": () =>
            buildPricingMarketTradesAuthenticityIntegrityProjectionHandlers(services.db),
"#;

/// The incumbent's handlers, byte for byte: each statement, its binds and the
/// order they are evaluated in.
#[test]
fn the_handlers_are_the_incumbent_text() {
    let fill = |text: &str, sqls: &[(&str, &str)]| {
        sqls.iter().fold(text.to_owned(), |text, (name, sql)| {
            assert_eq!(text.matches(name).count(), 1, "{name}");
            text.replace(name, sql)
        })
    };
    assert_eq!(
        include_str!("../../source-projection.ts"),
        fill(
            SOURCES,
            &[
                ("<RETAIN_LINES_SQL>", RETAIN_LINES_SQL),
                ("<INSERT_LINE_SQL>", INSERT_LINE_SQL),
                ("<CREATION_CUTOFF_SQL>", CREATION_CUTOFF_SQL),
                ("<SOLD_SQL>", SOLD_SQL),
                ("<DENOMINATION_SQL>", DENOMINATION_SQL),
                ("<CURRENCY_SQL>", CURRENCY_SQL),
                ("<CANCELLED_SQL>", CANCELLED_SQL),
                ("<SHIPMENT_SQL>", SHIPMENT_SQL),
                ("<SETTLED_SQL>", SETTLED_SQL),
                ("<RETURNED_SQL>", RETURNED_SQL),
            ],
        )
    );
    assert_eq!(
        include_str!("../../../payout-review-lock.ts"),
        fill(LOCK, &[("<LOCK_SQL>", LOCK_SQL)])
    );
    // The two fragments the integrity statements interpolate.
    const CUTOFF: &str = r#"${usePlacementCutoff ? "AND order_created_at <= $2" : ""}"#;
    let newer = INTEGRITY
        .split_once("const newerLinkageVersion = `")
        .and_then(|(_, rest)| rest.split_once("`;"))
        .unwrap()
        .0;
    let versioned = |sql: &str| {
        assert_eq!(sql.matches(newer).count(), 1);
        sql.replace(newer, "${newerLinkageVersion}")
    };
    let fraud = HOLD_FRAUD_SQL.replace("AND order_created_at <= $2", CUTOFF);
    assert_eq!(fraud.replace(CUTOFF, ""), ACCOUNT_FRAUD_SQL);
    assert_eq!(
        include_str!("../../../integrity/integrity-projection.ts"),
        fill(
            INTEGRITY,
            &[
                ("<FRAUD_SQL>", &fraud),
                ("<ORDER_FRAUD_SQL>", ORDER_FRAUD_SQL),
                ("<HOLD_CUTOFF_SQL>", HOLD_CUTOFF_SQL),
                ("<FLAGGED_SQL>", &versioned(FLAGGED_SQL)),
                ("<CLEARED_SQL>", &versioned(CLEARED_SQL)),
                ("<CASE_SQL>", CASE_SQL),
                ("<VERIFIED_SQL>", VERIFIED_SQL),
            ],
        )
    );
}

/// The two Settlement normalizers, as `hold_account` and `linkage` port them.
#[test]
fn the_normalizers_are_the_contract_text() {
    let linkage =
        include_str!("../../../../../../../../contracts/event-core/account-linkage-facts.ts");
    let holds =
        include_str!("../../../../../../../../contracts/event-core/payout-review-hold-facts.ts");
    assert!(linkage.ends_with(LINKAGE_RULES));
    assert!(linkage.contains(LINKAGE_KINDS));
    assert!(holds.ends_with(HOLD_RULES));
}

#[test]
fn an_order_locks_its_accounts_then_writes_its_lines_and_checks_the_cutoff() {
    let order = json!({
        "orderId": "ord_1", "sourceType": "cart-checkout",
        "sellerAccountId": "acc_s", "buyerAccountId": "acc_\"b\\",
        "lines": [
            { "lineId": "l1", "inventoryItemId": "inv_1", "catalogItemId": "cat_1",
              "productId": "p1", "unitPriceAmount": "12.50", "quantity": 2 },
            { "lineId": "l2", "catalogItemId": "cat_2", "productId": "p2",
              "unitPriceAmount": 3.0, "quantity": "1" },
        ],
    });
    let accounts = r#"{"acc_s","acc_\"b\\"}"#;
    let buyer = "acc_\"b\\";
    assert_eq!(
        ran(ORDER_CREATED, order.clone()),
        [
            (LOCK_SQL, bound(&[accounts])),
            (RETAIN_LINES_SQL, bound(&["ord_1", r#"{"l1","l2"}"#])),
            (
                INSERT_LINE_SQL,
                bound(&[
                    "ord_1", "l1", "inv_1", "acc_s", buyer, "cat_1", "p1", "12.50", "2", "listing",
                    AT
                ])
            ),
            (
                INSERT_LINE_SQL,
                bound(&[
                    "ord_1", "l2", "NULL", "acc_s", buyer, "cat_2", "p2", "3", "1", "listing", AT
                ])
            ),
            (CREATION_CUTOFF_SQL, bound(&["ord_1", accounts])),
        ]
    );
    for (source, channel) in [
        (json!("buy-now"), "buy-now"),
        (json!("offer-acceptance"), "offer-accepted"),
        // Not a channel: the table refuses the line on both sides.
        (json!("toString"), "NULL"),
        (json!(null), "NULL"),
    ] {
        let mut other = order.clone();
        other["sourceType"] = source;
        assert_eq!(ran(ORDER_CREATED, other)[2].1[9], channel);
    }
    let mut empty = order.clone();
    empty["lines"] = json!([]);
    let planned = ran(ORDER_CREATED, empty);
    assert_eq!(planned.len(), 3);
    assert_eq!(planned[1].1[1], "{}");
    for lines in [json!(null), json!("ab"), json!({}), json!([null])] {
        let mut refused = order.clone();
        refused["lines"] = lines.clone();
        assert_eq!(
            step(ORDER_CREATED, refused),
            Step::Throw("lines"),
            "{lines}"
        );
    }
    let mut nested = order;
    nested["lines"][0]["quantity"] = json!([2]);
    assert_eq!(step(ORDER_CREATED, nested), Step::Stall("quantity"));
}

#[test]
fn a_fact_with_two_members_runs_its_one_statement() {
    for (kind, sql, id, at) in [
        (ORDER_READY, SOLD_SQL, "orderId", "readyForFulfillmentAt"),
        (ORDER_CANCELLED, CANCELLED_SQL, "orderId", "cancelledAt"),
        (SHIPMENT_DELIVERED, SETTLED_SQL, "shipmentId", "deliveredAt"),
        (SHIPMENT_RETURNED, RETURNED_SQL, "shipmentId", "returnedAt"),
    ] {
        assert_eq!(
            ran(kind, json!({ id: "x", at: "t" })),
            [(sql, bound(&["x", "t"]))]
        );
        assert_eq!(ran(kind, json!({}))[0].1, bound(&["NULL", "NULL"]));
        assert_eq!(step(kind, json!({ id: {}, at: "t" })), Step::Stall(id));
    }
}

#[test]
fn a_shipment_names_each_line_it_carries() {
    let shipment =
        |lines: Value| json!({ "orderId": "ord_1", "shipmentId": "shp_1", "lines": lines });
    assert_eq!(
        ran(
            SHIPMENT_CREATED,
            shipment(json!([{ "orderLineId": "l1" }, 4]))
        ),
        [
            (SHIPMENT_SQL, bound(&["ord_1", "l1", "shp_1", AT])),
            (SHIPMENT_SQL, bound(&["ord_1", "NULL", "shp_1", AT])),
        ]
    );
    // A string iterates, and none of its characters names a line.
    for lines in [json!([]), json!("ab")] {
        assert!(ran(SHIPMENT_CREATED, shipment(lines)).is_empty());
    }
    for lines in [json!(null), json!({}), json!(2), json!([null])] {
        assert_eq!(
            step(SHIPMENT_CREATED, shipment(lines)),
            Step::Throw("lines")
        );
    }
}

#[test]
fn a_review_badge_flags_the_account_its_stream_names() {
    let badge = json!({ "badgeKey": "manual-payout-review" });
    assert_eq!(
        ran(BADGE_ASSIGNED, badge.clone()),
        [(ACCOUNT_FRAUD_SQL, bound(&["acc_1", AT]))]
    );
    assert!(ran(BADGE_ASSIGNED, json!({ "badgeKey": "trusted-seller" })).is_empty());
    assert_eq!(
        on("identity.user-usr_1", BADGE_ASSIGNED, badge),
        Step::Throw("streamId")
    );
}

#[test]
fn a_payment_binds_its_orders_as_one_array() {
    let captured =
        |orders: Value| json!({ "orderIds": orders, "currencyCode": "usd", "capturedAt": "t" });
    assert_eq!(
        ran(PAYMENT_CAPTURED, captured(json!(["ord_1", null, 7]))),
        [
            (
                DENOMINATION_SQL,
                bound(&[r#"{"ord_1",NULL,"7"}"#, "usd", "t"])
            ),
            (CURRENCY_SQL, bound(&[r#"{"ord_1",NULL,"7"}"#, "t"])),
        ]
    );
    let warned = |orders: Value| json!({ "orderIds": orders, "receivedAt": "t" });
    assert_eq!(
        ran(FRAUD_WARNING, warned(json!(["ord_1"]))),
        [(ORDER_FRAUD_SQL, bound(&[r#"{"ord_1"}"#, "t"]))]
    );
    for orders in [json!([]), json!("")] {
        assert!(ran(PAYMENT_CAPTURED, captured(orders.clone())).is_empty());
        assert!(ran(FRAUD_WARNING, warned(orders)).is_empty());
    }
    // Text without braces is bound as it is, for PostgreSQL to refuse.
    assert_eq!(ran(FRAUD_WARNING, warned(json!("ord_1")))[0].1[0], "ord_1");
    assert_eq!(
        step(FRAUD_WARNING, warned(json!(null))),
        Step::Throw("orderIds")
    );
    for orders in [json!({ "length": 1 }), json!([["ord_1"]])] {
        assert_eq!(step(FRAUD_WARNING, warned(orders)), Step::Stall("orderIds"));
    }
}

#[test]
fn only_a_passed_verdict_marks_a_case() {
    assert_eq!(
        ran(
            CASE_OPENED,
            json!({ "caseId": "case_1", "orderId": "ord_1", "openedAt": "t" })
        ),
        [(CASE_SQL, bound(&["case_1", "ord_1", "t"]))]
    );
    let verdict = |v: &str| json!({ "caseId": "case_1", "verdict": v });
    assert_eq!(
        ran(VERDICT_RECORDED, verdict("passed")),
        [(VERIFIED_SQL, bound(&["case_1", AT]))]
    );
    assert!(ran(VERDICT_RECORDED, verdict("failed")).is_empty());
}

#[test]
fn a_linkage_binds_its_normalized_cluster_and_its_place_in_the_stream() {
    let hash = "0a".repeat(32);
    let cluster = json!({
        "clusterHash": hash, "signalKind": "shared-address",
        "accountIds": [" acc_2", "acc_1", "acc_2 "],
    });
    let expected = bound(&[
        &hash,
        "shared-address",
        r#"{"acc_1","acc_2"}"#,
        AT,
        "4",
        "identity.account-acc_1",
        "9",
        "evt_1",
    ]);
    for (kind, sql) in [
        (LINKAGE_FLAGGED, FLAGGED_SQL),
        (LINKAGE_CLEARED, CLEARED_SQL),
    ] {
        assert_eq!(ran(kind, cluster.clone()), [(sql, expected.clone())]);
        for (member, value) in [
            ("clusterHash", json!("0A".repeat(32))),
            ("clusterHash", json!("0a".repeat(31))),
            ("signalKind", json!("shared-device")),
            ("accountIds", json!("acc_1")),
            ("accountIds", json!(["acc_1", " acc_1"])),
            ("accountIds", json!(["acc_1", 7])),
        ] {
            let mut refused = cluster.clone();
            refused[member] = value;
            assert_eq!(step(kind, refused), Step::Throw(member));
        }
    }
}

#[test]
fn a_hold_locks_records_its_cutoff_and_excludes() {
    let hold = json!({
        "accountId": " acc_1 ", "reason": "r".repeat(500), "source": "operator",
        "sourceReference": null,
    });
    assert_eq!(
        ran(HOLD_PLACED, hold.clone()),
        [
            (LOCK_SQL, bound(&[r#"{"acc_1"}"#])),
            (HOLD_CUTOFF_SQL, bound(&["acc_1", AT])),
            (HOLD_FRAUD_SQL, bound(&["acc_1", AT])),
        ]
    );
    for (member, value) in [
        ("accountId", json!(" ")),
        ("reason", json!("r".repeat(501))),
        ("reason", json!(null)),
        ("source", json!("system")),
        ("sourceReference", json!(" ")),
        ("sourceReference", json!(7)),
    ] {
        let mut refused = hold.clone();
        refused[member] = value;
        assert_eq!(step(HOLD_PLACED, refused), Step::Throw(member));
    }
}

#[test]
fn a_payload_that_is_not_an_object_stalls_and_another_type_is_skipped() {
    for (_, events, _) in MEMBERS {
        for kind in events {
            assert_eq!(step(kind, json!([])), Step::Stall("payload"));
        }
    }
    let mut other = Fact {
        id: "evt_1".into(),
        stream: "settlement.payout-review-hold-acc_1".into(),
        version: 1,
        position: 1,
        kind: "settlement.payout-review-hold.released".into(),
        payload: json!({}),
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    };
    assert_eq!(plan(&other), None);
    other.payload = json!(null);
    assert_eq!(plan(&other), None);
}

const LOCK: &str = r##"import type { PgQueryable } from "@chase-sets/event-core-postgres";

// Ordering and Settlement have independent subscription transactions. Take
// the same account locks before either side reads the other's committed work.
export async function lockPayoutReviewAccounts(db: PgQueryable, accountIds: readonly string[]) {
  await db.query(
    `<LOCK_SQL>`,
    [accountIds],
  );
}
"##;

const SOURCES: &str = r##"import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import { defineProjectorHandlers, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { lockPayoutReviewAccounts } from "../payout-review-lock";

/**
 * Ordering's own `sourceType` wire values (`@chase-sets/checkout-order-source`
 * `OrderingOrderSourceType`), duck-typed here the same way every other
 * pricing source-projection handler reads its producing context's event data
 * -- via an inline shape, not a cross-context type import.
 */
type OrderCreatedSourceType = "cart-checkout" | "buy-now" | "offer-acceptance";

/**
 * Trades Tape sale-channel vocabulary. Ordering's internal `sourceType`
 * values are translated to the tape's own channel language so the tape reads
 * naturally to pricing/analytics consumers without leaking Ordering's
 * checkout-flow-shaped enum.
 */
export type PricingMarketTradeSaleChannel = "listing" | "offer-accepted" | "buy-now";

const SALE_CHANNEL_BY_ORDER_SOURCE_TYPE: Readonly<Record<OrderCreatedSourceType, PricingMarketTradeSaleChannel>> = {
  "cart-checkout": "listing",
  "buy-now": "buy-now",
  "offer-acceptance": "offer-accepted",
};

function resolveSaleChannel(sourceType: OrderCreatedSourceType): PricingMarketTradeSaleChannel {
  return SALE_CHANNEL_BY_ORDER_SOURCE_TYPE[sourceType];
}

/**
 * Trades Tape projection: normalizes Ordering, Payments, and Fulfillment lifecycle
 * events into one row per order line in `pricing_market_trades`.
 *
 * Registered against the `ordering`, `payments`, and `fulfillment` event
 * subscriptions in `context.json` under the single
 * `pricing-market-trades-projection` projection name (mirrors the
 * multi-source `ordering-marketplace-supply-input-projection` pattern), so
 * the returned handler map covers every event type from either source and
 * each subscription selects its own subset via `filterToEventTypes`.
 */
export function buildPricingMarketTradesProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return {
    "ordering.order.created": async (event) => {
      const data = event.data as {
        orderId: string;
        sourceType: OrderCreatedSourceType;
        buyerAccountId: string;
        sellerAccountId: string;
        lines: Array<{
          lineId: string;
          inventoryItemId?: string;
          catalogItemId: string;
          productId: string;
          unitPriceAmount: string;
          quantity: number;
        }>;
      };
      const saleChannel = resolveSaleChannel(data.sourceType);

      const accountIds = [data.sellerAccountId, data.buyerAccountId];
      await lockPayoutReviewAccounts(db, accountIds);
      await db.query(`<RETAIN_LINES_SQL>`, [
        data.orderId,
        data.lines.map((line) => line.lineId),
      ]);

      for (const line of data.lines) {
        await db.query(
          `<INSERT_LINE_SQL>`,
          [
            data.orderId,
            line.lineId,
            line.inventoryItemId ?? null,
            data.sellerAccountId,
            data.buyerAccountId,
            line.catalogItemId,
            line.productId,
            line.unitPriceAmount,
            line.quantity,
            saleChannel,
            event.timing.recordedAt,
          ],
        );
      }

      // Creation replay fills the immutable time without resetting sold,
      // shipment or terminal exclusion state on retained rows.
      await db.query(
        `<CREATION_CUTOFF_SQL>`,
        [data.orderId, accountIds],
      );
    },
    "ordering.order.ready-for-fulfillment-recorded": async (event) => {
      const data = event.data as {
        orderId: string;
        readyForFulfillmentAt: string;
      };

      await db.query(
        `<SOLD_SQL>`,
        [data.orderId, data.readyForFulfillmentAt],
      );
    },
    "payments.payment-captured": async (event) => {
      const data = event.data as { orderIds: readonly string[]; currencyCode: string; capturedAt: string };
      if (data.orderIds.length === 0) return;

      await db.query(
        `<DENOMINATION_SQL>`,
        [data.orderIds, data.currencyCode, data.capturedAt],
      );
      await db.query(
        `<CURRENCY_SQL>`,
        [data.orderIds, data.capturedAt],
      );
    },
    "ordering.order.cancelled": async (event) => {
      const data = event.data as {
        orderId: string;
        cancelledAt: string;
      };

      await db.query(
        `<CANCELLED_SQL>`,
        [data.orderId, data.cancelledAt],
      );
    },
    ...defineProjectorHandlers<
      Pick<ChaseSetsEventPayloads, "fulfillment.shipment.created" | "fulfillment.shipment.delivered">
    >({
      "fulfillment.shipment.created": async (event) => {
        const { data } = event;

        for (const line of data.lines) {
          await db.query(
            `<SHIPMENT_SQL>`,
            [data.orderId, line.orderLineId, data.shipmentId, event.timing.recordedAt],
          );
        }
      },
      "fulfillment.shipment.delivered": async (event) => {
        const { data } = event;

        await db.query(
          `<SETTLED_SQL>`,
          [data.shipmentId, data.deliveredAt],
        );
      },
    }),
    "fulfillment.shipment.returned": async (event) => {
      const data = event.data as {
        shipmentId: string;
        returnedAt: string;
      };

      await db.query(
        `<RETURNED_SQL>`,
        [data.shipmentId, data.returnedAt],
      );
    },
  };
}
"##;

const INTEGRITY: &str = r##"import type { ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import { extractIdFromStreamId } from "@chase-sets/event-core";
import {
  normalizeAccountLinkageClearedPayload,
  normalizeAccountLinkageFlaggedPayload,
} from "@chase-sets/event-core/account-linkage-facts";
import {
  normalizePayoutReviewHoldPayload,
  payoutReviewHoldFactTypes,
} from "@chase-sets/event-core/payout-review-hold-facts";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { lockPayoutReviewAccounts } from "../payout-review-lock";

/**
 * Tape-integrity reactions: m107 risk-flag events retroactively exclude a
 * flagged account's/order's historical trades from market stats, and an m109
 * authenticity "passed" verdict sets the tape's `verified` marker. Same
 * `pricing-market-trades-projection` projection name and target table as
 * `../source/source-projection.ts` -- split into its own integrations
 * sub-folder because both the *sources* (identity, payments, settlement, authenticity)
 * and the *concern* (integrity, not tape construction) are distinct from the
 * ordering/fulfillment reactions that build the tape.
 *
 * Settlement's account-linkage lifecycle is the pair-scoped self-dealing
 * authority: a trade is excluded only when BOTH counterparties belong to the
 * same active cluster. Settlement hold placement is the broader, account-scoped
 * fraud path, with Identity badge assignments kept for frozen history. Every
 * retroactive stats change records the sold-day tuple for rollup repair.
 */

/** Identity's own AccountBadgeKey union, duck-typed -- see source-projection.ts's header note on this convention. */
type AccountBadgeKey = "founding-account" | "manual-payout-review" | "trusted-seller";

async function excludeAccountTradesForFraud(
  db: PgQueryable,
  accountId: string,
  recordedAt: string,
  usePlacementCutoff = false,
) {
  await db.query(
    `<FRAUD_SQL>`,
    [accountId, recordedAt],
  );
}

// Version zero marks a retained v1 row. The stopped v1 worker's checkpoint
// survives compaction of applied receipts, but can also cover failed or deferred events.
const newerLinkageVersion = `pricing_market_trade_linkage_clusters.stream_version < EXCLUDED.stream_version
             AND (pricing_market_trade_linkage_clusters.stream_version <> 0 OR NOT EXISTS (
               SELECT 1 FROM event_subscription_checkpoints AS legacy
               WHERE legacy.checkpoint_key = 'pricing-market-trades-projection:settlement:v1'
                 AND legacy.last_global_position >= $7::bigint
                 AND NOT EXISTS (
                   SELECT 1 FROM event_subscription_applications AS application
                   WHERE application.projection_key = legacy.checkpoint_key
                     AND application.event_id = $8 AND application.status <> 'applied'
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM event_projection_poison_events AS poison
                   WHERE poison.projection_key = legacy.checkpoint_key
                     AND poison.event_id = $8 AND poison.state <> 'resolved'
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM event_projection_blocked_streams AS blocked
                   WHERE blocked.projection_key = legacy.checkpoint_key
                     AND blocked.stream_id = $6 AND blocked.state IN ('blocked', 'retrying')
                     AND blocked.first_blocked_global_position <= $7::bigint
                 )
             ))`;

/** Preserve terminal exclusions from frozen badge history on rebuild. */
export function buildPricingMarketTradesIdentityIntegrityProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return {
    "identity.account.badge-assigned": async (event) => {
      const data = event.data as { badgeKey: AccountBadgeKey };
      if (data.badgeKey !== "manual-payout-review") {
        return;
      }
      const accountId = extractIdFromStreamId(event.streamId, "identity.account-");
      await excludeAccountTradesForFraud(db, accountId, event.timing.recordedAt);
    },
  };
}

/**
 * Reacts to Payments' Stripe early-fraud-warning receipt -- a real,
 * already-emitted m107 risk-flag event that carries the affected order ids
 * directly, making it the most precise retroactive-exclusion signal
 * available: every trade line on those orders is excluded, regardless of
 * which side (buyer or seller) the processor flagged.
 */
export function buildPricingMarketTradesPaymentsIntegrityProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return {
    "payments.payment-fraud-warning-received": async (event) => {
      const data = event.data as { orderIds: readonly string[]; receivedAt: string };
      if (data.orderIds.length === 0) {
        return;
      }

      await db.query(
        `<ORDER_FRAUD_SQL>`,
        [data.orderIds, data.receivedAt],
      );
    },
  };
}

/**
 * Projects Settlement's privacy-minimal account-linkage facts into Pricing's
 * local state and applies the pair-scoped tape exclusion. Re-flagging the
 * same cluster replaces its account set: newly covered pairs are excluded
 * and pairs no longer covered by any active cluster are restored.
 */
export function buildPricingMarketTradesSettlementIntegrityProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return {
    [payoutReviewHoldFactTypes.placed]: async (event) => {
      const { accountId } = normalizePayoutReviewHoldPayload(event.data);
      const placedAt = event.timing.recordedAt;
      await lockPayoutReviewAccounts(db, [accountId]);
      await db.query(
        `<HOLD_CUTOFF_SQL>`,
        [accountId, placedAt],
      );
      await excludeAccountTradesForFraud(db, accountId, placedAt, true);
    },
    "settlement.account-linkage.flagged": async (event) => {
      const data = normalizeAccountLinkageFlaggedPayload(event.data);

      await db.query(
        `<FLAGGED_SQL>`,
        [
          data.clusterHash,
          data.signalKind,
          data.accountIds,
          event.timing.recordedAt,
          event.streamVersion,
          event.streamId,
          event.globalPosition,
          event.id,
        ],
      );
    },
    "settlement.account-linkage.cleared": async (event) => {
      const data = normalizeAccountLinkageClearedPayload(event.data);

      await db.query(
        `<CLEARED_SQL>`,
        [
          data.clusterHash,
          data.signalKind,
          data.accountIds,
          event.timing.recordedAt,
          event.streamVersion,
          event.streamId,
          event.globalPosition,
          event.id,
        ],
      );
    },
  };
}

/**
 * Reacts to Authenticity's case lifecycle. `authenticity.case.opened` carries
 * `orderId` but not a verdict; `authenticity.case.verdict-recorded` carries
 * the verdict but only `caseId` (verdicts are per-order and all-or-nothing --
 * see authenticity/GLOSSARY.md). `pricing_market_trade_authenticity_cases`
 * bridges the two so a "passed" verdict can mark every trade line on the
 * case's order `verified`.
 *
 * A "failed" verdict is NOT reacted to here: failed verdicts are
 * refund-excluded via the existing `fulfillment.shipment.returned` handler in
 * `../source/source-projection.ts` once the failed case's return ships back
 * through Fulfillment -- no separate wiring needed.
 */
export function buildPricingMarketTradesAuthenticityIntegrityProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return {
    "authenticity.case.opened": async (event) => {
      const data = event.data as { caseId: string; orderId: string; openedAt: string };

      await db.query(
        `<CASE_SQL>`,
        [data.caseId, data.orderId, data.openedAt],
      );
    },
    "authenticity.case.verdict-recorded": async (event) => {
      const data = event.data as { caseId: string; verdict: "passed" | "failed" | "inconclusive"; decidedAt: string };
      if (data.verdict !== "passed") {
        return;
      }

      await db.query(
        `<VERIFIED_SQL>`,
        [data.caseId, event.timing.recordedAt],
      );
    },
  };
}
"##;

const LINKAGE_KINDS: &str = r##"export const accountLinkageSignalKinds = ["shared-instrument", "shared-address"] as const;
"##;

const LINKAGE_RULES: &str = r##"export function normalizeAccountLinkageClusterHash(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error("Account-linkage fact requires a lowercase 64-character clusterHash.");
  }
  return value;
}

function normalizeSignalKind(value: unknown): AccountLinkageSignalKind {
  if (!accountLinkageSignalKinds.includes(value as AccountLinkageSignalKind)) {
    throw new Error("Account-linkage fact signalKind is invalid.");
  }
  return value as AccountLinkageSignalKind;
}

function normalizeAccountIds(value: unknown): readonly AccountId[] {
  if (!Array.isArray(value)) {
    throw new Error("Account-linkage fact accountIds must be an array.");
  }
  const accountIds = [...new Set(value.map((entry) => (typeof entry === "string" ? entry.trim() : "")))].sort();
  if (accountIds.length < 2 || accountIds.some((accountId) => accountId.length === 0)) {
    throw new Error("Account-linkage fact requires at least two distinct accountIds.");
  }
  return accountIds as AccountId[];
}

export function normalizeAccountLinkageFlaggedPayload(input: unknown): AccountLinkageFlaggedPayload {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Account-linkage flagged fact payload is required.");
  }
  const candidate = input as Record<string, unknown>;
  return {
    clusterHash: normalizeAccountLinkageClusterHash(candidate.clusterHash),
    signalKind: normalizeSignalKind(candidate.signalKind),
    accountIds: normalizeAccountIds(candidate.accountIds),
  };
}

export function normalizeAccountLinkageClearedPayload(input: unknown): AccountLinkageClearedPayload {
  return normalizeAccountLinkageFlaggedPayload(input);
}
"##;

const HOLD_RULES: &str = r##"export function normalizePayoutReviewHoldPayload(input: unknown): PayoutReviewHoldPayload {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Payout review hold payload is required.");
  const value = input as Record<string, unknown>;
  const accountId = typeof value.accountId === "string" ? value.accountId.trim() : "";
  const reason = typeof value.reason === "string" ? value.reason.trim() : "";
  const source = value.source;
  const sourceReference =
    value.sourceReference === null || value.sourceReference === undefined
      ? null
      : typeof value.sourceReference === "string"
        ? value.sourceReference.trim()
        : "";
  if (!accountId) throw new Error("Payout review hold accountId is required.");
  if (reason.length < 1 || reason.length > 500) throw new Error("Payout review hold reason must be 1–500 characters.");
  if (source !== "operator" && source !== "risk-alert" && source !== "badge-migration")
    throw new Error("Payout review hold source is invalid.");
  if (sourceReference === "") throw new Error("Payout review hold sourceReference is invalid.");
  return { factSchemaVersion: 1, accountId: accountId as AccountId, reason, source, sourceReference };
}
"##;

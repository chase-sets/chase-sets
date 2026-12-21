use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const CONTRACT: &str = include_str!("../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../context.json");

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "collections.saved-list-list_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn writes(kind: &str, data: Value) -> Vec<Statement> {
    match plan(&fact(kind, data)) {
        Ok(Some(statements)) => statements,
        other => panic!("{other:?}"),
    }
}

fn stop(kind: &str, data: Value) -> Stop {
    match plan(&fact(kind, data)) {
        Err(stop) => stop,
        other => panic!("{other:?}"),
    }
}

/// A canonical estimate as Pricing publishes it.
pub(crate) fn estimate_data() -> Map<String, Value> {
    match json!({
        "schemaVersion": 1,
        "catalogItemId": "ci_1",
        "productId": "prd_1",
        "estimateVersion": "3",
        "window": {"startedAt": "2026-11-01T00:00:00.000Z", "endedAt": "2026-12-01T00:00:00.000Z"},
        "amount": "12.5",
        "currencyCode": "USD",
        "band": {"lowAmount": "10", "highAmount": "15.00"},
        "confidence": "medium",
        "estimatedAt": "2026-12-01T00:00:00.000Z",
        "freshUntil": "2026-12-03T00:00:00.000Z",
        "disclosure": "account",
        "previousAmount": null,
        "inputs": {"sales": 4}
    }) {
        Value::Object(fields) => fields,
        _ => unreachable!(),
    }
}

fn with(changes: Value) -> Value {
    let mut data = estimate_data();
    for (key, value) in changes.as_object().unwrap() {
        if value == &json!("<undefined>") {
            data.remove(key);
        } else {
            data.insert(key.clone(), value.clone());
        }
    }
    Value::Object(data)
}

fn runner<'a>(contract: &'a Value, replay: &Replay) -> &'a Value {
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
    s
}

/// The replays are the incumbent subscriptions as Collections' worker graph
/// declares them, so a change there fails here.
#[test]
fn replays_both_incumbent_subscriptions_in_manifest_order() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    for (replay, events, order, chunk) in [
        (
            LISTS,
            &LISTS_EVENT_TYPES[..],
            LISTS_ORDER,
            json!("<undefined>"),
        ),
        (
            ESTIMATES,
            &ESTIMATES_EVENT_TYPES[..],
            ESTIMATES_ORDER,
            json!(ESTIMATES_CASCADE_BUDGET),
        ),
    ] {
        let s = runner(&contract, &replay);
        assert!(replay.valid());
        assert_eq!(
            replay.lease,
            format!("projection-group:collections.{PROJECTION}")
        );
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{}:v1", replay.source)
        );
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(s["checkpointBatchSize"], json!(100));
        assert_eq!(s["order"], json!(order));
        assert_eq!(replay.checkpoint_stride.get(), 100);
        assert_eq!(s["projectionCascadeChunkSize"], chunk);
        match replay.cascades {
            Cascades::Disabled => assert_eq!(chunk, json!("<undefined>")),
            Cascades::Bounded { budget } => assert_eq!(chunk, json!(budget.get())),
        }
        for unset in [
            "projectionTransactionTimeoutMs",
            "projectionStatementTimeoutMs",
            "streamPrefixes",
        ] {
            assert_eq!(s[unset], json!("<undefined>"), "{unset}");
        }
        assert_eq!(s["inlineApply"], json!(false));
        assert_eq!(s["eventTypes"], json!(events));
        assert_eq!(replay.event_types, events);
        let mut handlers: Vec<&str> = s["handlers"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        handlers.sort_unstable();
        let mut types = events.to_vec();
        types.sort_unstable();
        assert_eq!(handlers, types);
    }
    const { assert!(LISTS_ORDER < ESTIMATES_ORDER) };
}

/// Collections declares a truncating group over the three tables, required
/// during bootstrap with no revision of its own, and registers each source's
/// own handler set.
#[test]
fn the_context_declares_the_group_reset_and_tables() {
    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let groups: Vec<&Value> = manifest["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    let [group] = groups.as_slice() else {
        panic!("one saved list valuation group");
    };
    assert_eq!(
        group["sourceContextNames"],
        json!([LISTS.source, ESTIMATES.source])
    );
    assert!(group.get("optionalSourceContextNames").is_none());
    assert!(group.get("projectionRevision").is_none());
    assert_eq!(group["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(group["requiredDuringBootstrap"], json!(true));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    let subscriptions: Vec<&Value> = manifest["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 2);
    for (s, replay, events) in [
        (subscriptions[0], LISTS, &LISTS_EVENT_TYPES[..]),
        (subscriptions[1], ESTIMATES, &ESTIMATES_EVENT_TYPES[..]),
    ] {
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["eventTypes"], json!(events));
        assert!(s.get("sourceContextMount").is_none());
        assert!(s.get("streamPrefixes").is_none());
        assert_eq!(s["projectionHandlerSetNames"], json!([PROJECTION]));
    }
    let index = include_str!("../../../../../index.ts");
    for (source, builder) in [
        (
            "collections",
            "buildSavedListValuationCollectionProjectionHandlers",
        ),
        (
            "pricing",
            "buildSavedListValuationPricingProjectionHandlers",
        ),
    ] {
        assert_eq!(
            index
                .matches(&format!(
                    "        \"{source}.{PROJECTION}\": () =>\n          {builder}(services.db),\n"
                ))
                .count(),
            1,
            "{source}"
        );
    }
}

/// The incumbent's handlers, byte for byte: each statement, its binds and
/// the order they are evaluated in. `updateList` interpolates the column.
#[test]
fn the_handlers_are_the_incumbent_text() {
    let template = LIFECYCLE_SQL.replace("SET lifecycle = $2", "SET ${column} = $2");
    assert_eq!(
        VISIBILITY_SQL,
        template.replace("SET ${column} = $2", "SET visibility = $2")
    );
    let source = include_str!("../../projection.ts");
    assert_eq!(
        source,
        INCUMBENT
            .replace("<CREATED_SQL>", CREATED_SQL)
            .replace("<LINE_CHANGED_SQL>", LINE_CHANGED_SQL)
            .replace("<LINE_REMOVED_SQL>", LINE_REMOVED_SQL)
            .replace("<ESTIMATED_SQL>", ESTIMATED_SQL)
            .replace("<LIST_UPDATE_SQL>", &template)
            .replace("<LINE_ADDED_SQL>", LINE_ADDED_SQL)
    );
    // The decoder and the money helpers it calls, as ported here.
    assert_eq!(
        include_str!("../../../integrations/pricing/market-price-estimated.ts"),
        DECODER
    );
    let money = include_str!("../../../../../../../contracts/primitives/money.ts");
    for line in [
        "export const MONEY_AMOUNT_MAX_CENTS = 999_999_999_999n;\n",
        "const MONEY_DECIMAL_PATTERN = /^\\d+(?:\\.\\d{1,2})?$/;\n",
        "  const text = value.trim();\n",
        "  const fractionalCents = BigInt(fractionalPart.padEnd(2, \"0\"));\n",
        "  if (cents > (options.maxCents ?? MONEY_AMOUNT_MAX_CENTS)) {\n",
        "export function normalizeMoneyAmount(value: string): MoneyAmount {\n  return centsToMoneyAmount(moneyToCents(value));\n}\n",
        "export function compareMoneyAmounts(left: string, right: string): -1 | 0 | 1 {\n  const difference = signedMoneyToCents(left) - signedMoneyToCents(right);\n",
        "  return `${sign}${absolute / 100n}.${(absolute % 100n).toString().padStart(2, \"0\")}`;\n",
    ] {
        assert_eq!(money.matches(line).count(), 1, "{line}");
    }
    assert_eq!(money::MONEY_AMOUNT_MAX_CENTS, 999_999_999_999);
}

#[test]
fn a_creation_upserts_the_list_active() {
    assert_eq!(
        writes(
            CREATED,
            json!({"listId": "list_1", "ownerAccountId": "acc_1", "visibility": "private", "createdAt": AT, "title": "T"})
        ),
        vec![Statement {
            sql: CREATED_SQL,
            values: vec![s("list_1"), s("acc_1"), s("private"), s("4"), s(AT)],
        }]
    );
    // Missing members bind NULL; numbers and booleans their text.
    assert_eq!(
        writes(CREATED, json!({"listId": 7, "visibility": true}))[0].values,
        vec![s("7"), None, s("true"), s("4"), None]
    );
}

#[test]
fn list_changes_update_one_column() {
    assert_eq!(
        writes(ARCHIVED, json!({"listId": "list_1", "archivedAt": AT})),
        vec![Statement {
            sql: LIFECYCLE_SQL,
            values: vec![s("list_1"), s("archived"), s("4"), s(AT)],
        }]
    );
    assert_eq!(
        writes(
            VISIBILITY_CHANGED,
            json!({"listId": "list_1", "visibility": "public", "changedAt": AT})
        ),
        vec![Statement {
            sql: VISIBILITY_SQL,
            values: vec![s("list_1"), s("public"), s("4"), s(AT)],
        }]
    );
}

#[test]
fn a_line_is_added_from_its_product() {
    let data = json!({
        "listId": "list_1",
        "lineId": "line_1",
        "product": {"catalogItemId": "ci_1", "productId": "prd_1", "selectedOptions": []},
        "trackedQuantity": 2,
        "addedAt": AT
    });
    assert_eq!(
        writes(LINE_ADDED, data),
        vec![Statement {
            sql: LINE_ADDED_SQL,
            values: vec![
                s("list_1"),
                s("line_1"),
                s("ci_1"),
                s("prd_1"),
                s("2"),
                s("4"),
                s(AT)
            ],
        }]
    );
    // A product that is not an object reads both members as undefined.
    for product in [json!("prd"), json!(5), json!(false), json!(["ci_1"])] {
        assert_eq!(
            writes(LINE_ADDED, json!({"listId": "l", "product": product}))[0].values[2..4],
            [None, None]
        );
    }
    // A fractional quantity is sent as its text for PostgreSQL to refuse.
    assert_eq!(
        writes(LINE_ADDED, json!({"product": {}, "trackedQuantity": 2.5}))[0].values[4],
        s("2.5")
    );
}

#[test]
fn a_line_without_a_product_throws_before_any_stall() {
    for data in [
        json!({"listId": "l"}),
        json!({"listId": "l", "product": null}),
        json!({"listId": ["l"], "product": null}),
        json!({"listId": {"a": 1}}),
    ] {
        assert_eq!(stop(LINE_ADDED, data), Stop::Poison);
    }
    assert_eq!(
        stop(
            LINE_ADDED,
            json!({"listId": ["l"], "product": {"catalogItemId": "c"}})
        ),
        Stop::ArrayBind("listId")
    );
    assert_eq!(
        stop(LINE_ADDED, json!({"product": {"catalogItemId": {"a": 1}}})),
        Stop::ObjectBind("catalogItemId")
    );
}

#[test]
fn line_changes_and_removals_are_version_guarded_updates() {
    assert_eq!(
        writes(
            LINE_CHANGED,
            json!({"listId": "l", "lineId": "x", "trackedQuantity": 3, "changedAt": AT})
        ),
        vec![Statement {
            sql: LINE_CHANGED_SQL,
            values: vec![s("l"), s("x"), s("3"), s("4"), s(AT)],
        }]
    );
    assert_eq!(
        writes(
            LINE_REMOVED,
            json!({"listId": "l", "lineId": "x", "changedAt": AT})
        ),
        vec![Statement {
            sql: LINE_REMOVED_SQL,
            values: vec![s("l"), s("x"), s("4"), s(AT)],
        }]
    );
    assert_eq!(
        stop(LINE_REMOVED, json!({"listId": "l", "lineId": [1]})),
        Stop::ArrayBind("lineId")
    );
}

#[test]
fn other_types_and_payloads_that_are_not_objects() {
    assert_eq!(
        plan(&fact("collections.saved-list.line-reordered", json!({}))),
        Ok(None)
    );
    for payload in [json!(null), json!([]), json!("x")] {
        assert_eq!(stop(CREATED, payload.clone()), Stop::Data);
        assert_eq!(stop(ESTIMATED, payload), Stop::Data);
    }
}

#[test]
fn an_estimate_upserts_its_decoded_values() {
    assert_eq!(
        writes(ESTIMATED, Value::Object(estimate_data())),
        vec![Statement {
            sql: ESTIMATED_SQL,
            values: vec![
                s("ci_1"),
                s("prd_1"),
                s("3"),
                s("2026-11-01T00:00:00.000Z"),
                s("2026-12-01T00:00:00.000Z"),
                s("12.50"),
                s("usd"),
                s("10.00"),
                s("15.00"),
                s("medium"),
                s("2026-12-01T00:00:00.000Z"),
                s("2026-12-03T00:00:00.000Z"),
                s("account"),
                s("9"),
                s(AT),
            ],
        }]
    );
    // Texts are trimmed; a band of null binds two NULLs; the equal bounds and
    // the equal times are allowed.
    let values = writes(
        ESTIMATED,
        with(json!({
            "catalogItemId": " ci_2\u{feff}",
            "productId": "\tprd",
            "estimateVersion": " 4 ",
            "amount": " 007 ",
            "currencyCode": " \u{212a}rW ",
            "band": null,
            "window": {"startedAt": "2026-12-01T00:00:00Z ", "endedAt": "2026-12-01T00:00:00.000Z"},
            "freshUntil": "2026-12-01T00:00:00.000Z"
        })),
    )
    .remove(0)
    .values;
    assert_eq!(
        values[..9],
        [
            s("ci_2"),
            s("prd"),
            s("4"),
            s("2026-12-01T00:00:00Z"),
            s("2026-12-01T00:00:00.000Z"),
            s("7.00"),
            s("krw"),
            None,
            None
        ]
    );
    assert_eq!(
        writes(
            ESTIMATED,
            with(
                json!({"band": {"lowAmount": "12.50", "highAmount": "12.5"}, "schemaVersion": 1.0})
            )
        )[0]
        .values[7..9],
        [s("12.50"), s("12.50")]
    );
    // Band amounts are trimmed as the incumbent's text reader does.
    assert_eq!(
        writes(
            ESTIMATED,
            with(json!({"band": {"lowAmount": " 10 ", "highAmount": "\t15.5 "}}))
        )[0]
        .values[7..9],
        [s("10.00"), s("15.50")]
    );
}

#[test]
fn the_decoder_refusals_quarantine_the_stream() {
    for changes in [
        json!({"schemaVersion": "1"}),
        json!({"schemaVersion": 2}),
        json!({"schemaVersion": "<undefined>"}),
        json!({"window": null}),
        json!({"window": ["a", "b"]}),
        json!({"band": "<undefined>"}),
        json!({"band": []}),
        json!({"amount": 12.5}),
        json!({"amount": " "}),
        json!({"amount": "12.345"}),
        json!({"amount": "-1"}),
        json!({"amount": "10000000000"}),
        json!({"band": {"lowAmount": "13", "highAmount": "15"}}),
        json!({"band": {"lowAmount": "10", "highAmount": "12.49"}}),
        json!({"band": {"lowAmount": "10"}}),
        json!({"window": {"startedAt": "2026-12-02T00:00:00.000Z", "endedAt": "2026-12-01T00:00:00.000Z"}}),
        json!({"freshUntil": "2026-11-30T23:59:59.999Z"}),
        json!({"estimatedAt": "infinity"}),
        json!({"estimatedAt": ""}),
        json!({"catalogItemId": null}),
        json!({"productId": " "}),
        json!({"estimateVersion": 3}),
        json!({"currencyCode": "us"}),
        json!({"currencyCode": "usdx"}),
        json!({"currencyCode": "u5d"}),
        json!({"currencyCode": "\u{130}ab"}),
        json!({"confidence": " low"}),
        json!({"confidence": "LOW"}),
        json!({"disclosure": "private"}),
        json!({"disclosure": null}),
        // A refusal elsewhere throws whatever the unparsed time would do.
        json!({"estimatedAt": "2026-12-01", "disclosure": "x"}),
    ] {
        assert_eq!(
            stop(ESTIMATED, with(changes.clone())),
            Stop::Poison,
            "{changes}"
        );
    }
}

#[test]
fn a_time_this_port_does_not_parse_stalls() {
    for (changes, name) in [
        (json!({"estimatedAt": "2026-12-01"}), "estimatedAt"),
        (json!({"freshUntil": "Dec 3, 2026"}), "freshUntil"),
        (
            json!({"window": {"startedAt": "2026-11-01T00:00:00", "endedAt": "2026-12-01T00:00:00.000Z"}}),
            "window.startedAt",
        ),
    ] {
        assert_eq!(stop(ESTIMATED, with(changes)), Stop::Unparsed(name));
    }
}

#[test]
fn money_follows_the_incumbent_helpers() {
    for (text, cents) in [
        ("0", Some(0)),
        ("1", Some(100)),
        ("1.5", Some(150)),
        ("01.05", Some(105)),
        (" 2.00\n", Some(200)),
        ("\u{feff}3\u{a0}", Some(300)),
        ("9999999999.99", Some(999_999_999_999)),
        ("0000000000009999999999.99", Some(999_999_999_999)),
        ("10000000000.00", None),
        ("1.234", None),
        ("1.", None),
        (".5", None),
        ("-1", None),
        ("+1", None),
        ("1e3", None),
        ("", None),
        ("\u{0661}", None),
        ("1 2", None),
    ] {
        assert_eq!(money::money_to_cents(text), cents, "{text:?}");
    }
    assert_eq!(money::format_cents(0), "0.00");
    assert_eq!(money::format_cents(105), "1.05");
}

const INCUMBENT: &str = r##"import type { ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { SavedListEventPayloads, SavedListProductSelection } from "../../saved-lists/domain";
import { marketPriceEstimatedEventType, type SavedListValuationProjectionFanoutObservation } from "../domain/contracts";
import { decodeMarketPriceEstimated } from "../integrations/pricing/market-price-estimated";

export type SavedListValuationProjectionObserver = Readonly<{
  marketEstimateProjected?: (observation: SavedListValuationProjectionFanoutObservation) => void;
}>;

export function buildSavedListValuationCollectionProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return {
    "collections.saved-list.created": async (event) => {
      const data = event.data as SavedListEventPayloads["collections.saved-list.created"];
      await db.query(
        `<CREATED_SQL>`,
        [data.listId, data.ownerAccountId, data.visibility, event.streamVersion, data.createdAt],
      );
    },
    "collections.saved-list.archived": async (event) => {
      const data = event.data as SavedListEventPayloads["collections.saved-list.archived"];
      await updateList(db, data.listId, event.streamVersion, data.archivedAt, "lifecycle", "archived");
    },
    "collections.saved-list.visibility-changed": async (event) => {
      const data = event.data as SavedListEventPayloads["collections.saved-list.visibility-changed"];
      await updateList(db, data.listId, event.streamVersion, data.changedAt, "visibility", data.visibility);
    },
    "collections.saved-list.line-added": async (event) => {
      const data = event.data as SavedListEventPayloads["collections.saved-list.line-added"];
      await upsertLine(db, {
        listId: data.listId,
        lineId: data.lineId,
        product: data.product,
        trackedQuantity: data.trackedQuantity,
        sourceVersion: event.streamVersion,
        changedAt: data.addedAt,
      });
    },
    "collections.saved-list.line-changed": async (event) => {
      const data = event.data as SavedListEventPayloads["collections.saved-list.line-changed"];
      await db.query(
        `<LINE_CHANGED_SQL>`,
        [data.listId, data.lineId, data.trackedQuantity, event.streamVersion, data.changedAt],
      );
    },
    "collections.saved-list.line-removed": async (event) => {
      const data = event.data as SavedListEventPayloads["collections.saved-list.line-removed"];
      await db.query(
        `<LINE_REMOVED_SQL>`,
        [data.listId, data.lineId, event.streamVersion, data.changedAt],
      );
    },
  };
}

export function buildSavedListValuationPricingProjectionHandlers(
  db: PgQueryable,
  observer: SavedListValuationProjectionObserver = {},
): ProjectorHandlerMap {
  return {
    [marketPriceEstimatedEventType]: async (event) => {
      const estimate = decodeMarketPriceEstimated(event.data);
      await db.query(
        `<ESTIMATED_SQL>`,
        [
          estimate.catalogItemId,
          estimate.productId,
          estimate.estimateVersion,
          estimate.windowStartedAt,
          estimate.windowEndedAt,
          estimate.amount,
          estimate.currencyCode,
          estimate.band?.lowAmount ?? null,
          estimate.band?.highAmount ?? null,
          estimate.confidence,
          estimate.estimatedAt,
          estimate.freshUntil,
          estimate.disclosure,
          event.globalPosition,
          event.timing.recordedAt,
        ],
      );

      if (observer.marketEstimateProjected) {
        const affected = await db.query<{ affected_list_count: string }>(
          `SELECT COUNT(DISTINCT list_id)::text AS affected_list_count
           FROM collections_saved_list_valuation_lines
           WHERE catalog_catalog_item_id = $1 AND product_id = $2 AND active`,
          [estimate.catalogItemId, estimate.productId],
        );
        observer.marketEstimateProjected({
          productId: estimate.productId,
          affectedListCount: Number(affected.rows[0]?.affected_list_count ?? 0),
          strategy: "join-on-read",
        });
      }
    },
  };
}

async function updateList(
  db: PgQueryable,
  listId: string,
  sourceVersion: number,
  changedAt: string,
  column: "lifecycle" | "visibility",
  value: string,
): Promise<void> {
  await db.query(
    `<LIST_UPDATE_SQL>`,
    [listId, value, sourceVersion, changedAt],
  );
}

async function upsertLine(
  db: PgQueryable,
  input: Readonly<{
    listId: string;
    lineId: string;
    product: SavedListProductSelection;
    trackedQuantity: number;
    sourceVersion: number;
    changedAt: string;
  }>,
): Promise<void> {
  await db.query(
    `<LINE_ADDED_SQL>`,
    [
      input.listId,
      input.lineId,
      input.product.catalogItemId,
      input.product.productId,
      input.trackedQuantity,
      input.sourceVersion,
      input.changedAt,
    ],
  );
}
"##;

const DECODER: &str = r##"import { compareMoneyAmounts, normalizeMoneyAmount } from "@chase-sets/primitives/money";
import type { MarketEstimateConfidence, MarketEstimateDisclosure } from "@chase-sets/market-estimate-display";
import type { SavedListMarketEstimate } from "../../domain/contracts";

export type MarketPriceEstimatedEventData = Readonly<{
  schemaVersion: 1;
  catalogItemId: string;
  productId: string;
  estimateVersion: string;
  window: Readonly<{ startedAt: string; endedAt: string }>;
  amount: string;
  currencyCode: string;
  band: Readonly<{ lowAmount: string; highAmount: string }> | null;
  confidence: MarketEstimateConfidence;
  estimatedAt: string;
  freshUntil: string;
  disclosure: MarketEstimateDisclosure;
}>;

/**
 * Anti-corruption boundary for Pricing's published estimate fact. The
 * publisher owns the wire vocabulary; Collections immediately normalizes it
 * into the smaller display contract needed by Saved List valuation.
 */
export function decodeMarketPriceEstimated(data: unknown): SavedListMarketEstimate {
  const record = object(data, "MarketPriceEstimated data");
  if (record.schemaVersion !== 1) {
    throw new Error("MarketPriceEstimated schema version must be 1.");
  }
  const window = object(record.window, "MarketPriceEstimated window");
  const band = record.band === null ? null : object(record.band, "MarketPriceEstimated band");
  const amount = normalizeMoneyAmount(text(record.amount, "amount"));
  const lowAmount = band ? normalizeMoneyAmount(text(band.lowAmount, "band.lowAmount")) : null;
  const highAmount = band ? normalizeMoneyAmount(text(band.highAmount, "band.highAmount")) : null;
  if (
    lowAmount &&
    highAmount &&
    (compareMoneyAmounts(lowAmount, amount) > 0 || compareMoneyAmounts(amount, highAmount) > 0)
  ) {
    throw new Error("MarketPriceEstimated band must contain its estimate amount.");
  }
  const windowStartedAt = isoTimestamp(window.startedAt, "window.startedAt");
  const windowEndedAt = isoTimestamp(window.endedAt, "window.endedAt");
  const estimatedAt = isoTimestamp(record.estimatedAt, "estimatedAt");
  const freshUntil = isoTimestamp(record.freshUntil, "freshUntil");
  if (Date.parse(windowEndedAt) < Date.parse(windowStartedAt)) {
    throw new Error("MarketPriceEstimated window must end after it starts.");
  }
  if (Date.parse(freshUntil) < Date.parse(estimatedAt)) {
    throw new Error("MarketPriceEstimated freshUntil must not precede estimatedAt.");
  }

  return {
    catalogItemId: text(record.catalogItemId, "catalogItemId"),
    productId: text(record.productId, "productId"),
    estimateVersion: text(record.estimateVersion, "estimateVersion"),
    windowStartedAt,
    windowEndedAt,
    amount,
    currencyCode: currencyCode(record.currencyCode),
    band: lowAmount && highAmount ? { lowAmount, highAmount } : null,
    confidence: oneOf(record.confidence, ["low", "medium", "high"] as const, "confidence"),
    estimatedAt,
    freshUntil,
    disclosure: oneOf(record.disclosure, ["internal", "account", "public"] as const, "disclosure"),
  };
}

function object(value: unknown, fieldName: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${fieldName} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`MarketPriceEstimated ${fieldName} is required.`);
  }
  return value.trim();
}

function isoTimestamp(value: unknown, fieldName: string): string {
  const normalized = text(value, fieldName);
  if (!Number.isFinite(Date.parse(normalized))) {
    throw new Error(`MarketPriceEstimated ${fieldName} must be an ISO timestamp.`);
  }
  return normalized;
}

function currencyCode(value: unknown): string {
  const normalized = text(value, "currencyCode").toLowerCase();
  if (!/^[a-z]{3}$/.test(normalized)) {
    throw new Error("MarketPriceEstimated currencyCode must be a three-letter code.");
  }
  return normalized;
}

function oneOf<const TValues extends readonly string[]>(
  value: unknown,
  values: TValues,
  fieldName: string,
): TValues[number] {
  if (typeof value !== "string" || !values.includes(value)) {
    throw new Error(`MarketPriceEstimated ${fieldName} is invalid.`);
  }
  return value as TValues[number];
}
"##;

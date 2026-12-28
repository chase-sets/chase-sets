use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "inventory.item-itm_1".into(),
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

fn planned(kind: &str, data: Value) -> Plan {
    plan(&fact(kind, data)).unwrap().unwrap()
}

fn one(sql: &'static str, values: Vec<Option<String>>) -> Plan {
    Plan::Run(vec![Statement { sql, values }])
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:inventory:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:ordering.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Ordering's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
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
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let mut handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    handlers.sort_unstable();
    let mut types = EVENT_TYPES;
    types.sort_unstable();
    assert_eq!(handlers, types);
}

/// Ordering declares a replay-only group at revision 2 over the three
/// tables, read from Inventory, and registers the projection's own handlers.
#[test]
fn the_context_declares_the_subscription_reset_and_tables() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(true));
    assert_eq!(groups[0]["projectionRevision"], json!(REPLAY.revision));
    let subscriptions: Vec<&Value> = context["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 1);
    assert_eq!(subscriptions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(
        subscriptions[0]["subscriptionVersion"],
        json!(REPLAY.version)
    );
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(
        subscriptions[0]["projectionHandlerSetNames"],
        json!([PROJECTION])
    );
    assert!(subscriptions[0].get("streamPrefixes").is_none());
    assert!(subscriptions[0].get("filterToEventTypes").is_none());
    let index = include_str!("../../../../../../index.ts");
    assert_eq!(
        index
            .matches("          \"inventory.ordering-inventory-supply-input-projection\": () =>\n            buildOrderingInventorySupplyProjectionHandlers(services.db),\n")
            .count(),
        1
    );
}

/// The incumbent's inventory handlers and their helpers, byte for byte to
/// the end of the file: the statements, their binds and their order.
#[test]
fn the_handlers_are_the_incumbent_text() {
    let file = include_str!("../../supply-projection.ts");
    let start = file
        .find("async function markOrderingInventoryHoldTerminal")
        .unwrap();
    assert_eq!(
        &file[start..],
        format!(
            r##"async function markOrderingInventoryHoldTerminal(
  db: PgQueryable,
  params: Readonly<{{
    holdId: string;
    status: "released" | "expired" | "consumed";
    releasedAt: string;
    recordedAt: string;
    streamVersion: number;
  }}>,
): Promise<void> {{
  await db.query(
    `{HOLD_TERMINAL_SQL}`,
    [params.holdId, params.status, params.releasedAt, params.recordedAt, params.streamVersion],
  );
}}

async function advanceInventoryItemVersion(db: PgQueryable, itemId: string, streamVersion: number): Promise<void> {{
  await db.query(
    `{ADVANCE_SQL}`,
    [itemId, streamVersion],
  );
}}

export function buildOrderingInventorySupplyProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {{
  return defineProjectorHandlers<ChaseSetsEventPayloads>({{
    "inventory.item.created": async (event) => {{
      const data = event.data;

      await db.query(
        `{ITEM_CREATED_SQL}`,
        [
          data.itemId,
          data.accountId,
          data.catalogItemId,
          data.productId,
          data.totalQuantity,
          event.timing.recordedAt,
          event.streamVersion,
        ],
      );
    }},
    "inventory.item.adjusted": async (event) => {{
      const data = event.data;

      await db.query(
        `{ITEM_ADJUSTED_SQL}`,
        [data.itemId, data.quantityDelta, event.timing.recordedAt, event.streamVersion],
      );
    }},
    "inventory.item.stock-authority-claimed": async (event, context) => {{
      const projectionDb = resolveProjectionDb(context, db);
      const {{ itemId, authorityRef, operation }} = event.data;
      if (operation === "hold-placement") {{
        const hold = await projectionDb.query(
          `{HOLD_KNOWN_SQL}`,
          [authorityRef, itemId],
        );
        if (hold.rows.length === 0) {{
          // A source page can end after the claim but before its hold, even within one source commit.
          await projectionDb.query(
            `{PENDING_CLAIM_SQL}`,
            [authorityRef, itemId, event.streamVersion],
          );
          return;
        }}
      }}
      await advanceInventoryItemVersion(projectionDb, itemId, event.streamVersion);
    }},
    "inventory.item.offline-sale-recorded": async (event, context) => {{
      await advanceInventoryItemVersion(resolveProjectionDb(context, db), event.data.itemId, event.streamVersion);
    }},
    "inventory.hold.placed": async (event, context) => {{
      const projectionDb = resolveProjectionDb(context, db);
      const data = event.data;

      await projectionDb.query(
        `{HOLD_PLACED_SQL}`,
        [data.holdId, data.itemId, data.accountId, data.quantity, event.timing.recordedAt, event.streamVersion],
      );
      await projectionDb.query(
        `{CLAIM_RESOLVED_SQL}`,
        [data.holdId, data.itemId],
      );
    }},
    "inventory.hold.converted": async (event) => {{
      const data = event.data;

      await db.query(
        `{HOLD_TOUCHED_SQL}`,
        [data.holdId, event.timing.recordedAt, event.streamVersion],
      );
    }},
    "inventory.hold.extended": async (event) => {{
      const data = event.data;

      await db.query(
        `{HOLD_TOUCHED_SQL}`,
        [data.holdId, event.timing.recordedAt, event.streamVersion],
      );
    }},
    "inventory.hold.released": async (event) => {{
      const data = event.data;

      await markOrderingInventoryHoldTerminal(db, {{
        holdId: data.holdId,
        status: "released",
        releasedAt: data.releasedAt,
        recordedAt: event.timing.recordedAt,
        streamVersion: event.streamVersion,
      }});
    }},
    "inventory.hold.expired": async (event) => {{
      const data = event.data;

      await markOrderingInventoryHoldTerminal(db, {{
        holdId: data.holdId,
        status: "expired",
        releasedAt: data.expiredAt,
        recordedAt: event.timing.recordedAt,
        streamVersion: event.streamVersion,
      }});
    }},
    "inventory.hold.consumed": async (event) => {{
      const data = event.data;

      await markOrderingInventoryHoldTerminal(db, {{
        holdId: data.holdId,
        status: "consumed",
        releasedAt: data.consumedAt,
        recordedAt: event.timing.recordedAt,
        streamVersion: event.streamVersion,
      }});
    }},
  }});
}}
"##
        )
    );
}

#[test]
fn an_item_is_created_adjusted_and_advanced() {
    assert_eq!(
        planned(
            ITEM_CREATED,
            json!({ "itemId": "itm_1", "accountId": "acc_1", "catalogItemId": "cat_1", "productId": "prd_1", "totalQuantity": 3, "extra": [1] })
        ),
        one(
            ITEM_CREATED_SQL,
            vec![
                s("itm_1"),
                s("acc_1"),
                s("cat_1"),
                s("prd_1"),
                s("3"),
                s(AT),
                s("4")
            ]
        )
    );
    assert_eq!(
        planned(
            ITEM_ADJUSTED,
            json!({ "itemId": "itm_1", "quantityDelta": -2 })
        ),
        one(ITEM_ADJUSTED_SQL, vec![s("itm_1"), s("-2"), s(AT), s("4")])
    );
    let advance = one(ADVANCE_SQL, vec![s("itm_1"), s("4")]);
    assert_eq!(planned(OFFLINE_SALE, json!({ "itemId": "itm_1" })), advance);
    // Only the string hold-placement checks the hold.
    for operation in [
        json!("sale"),
        json!(null),
        json!(["hold-placement"]),
        json!("Hold-placement"),
    ] {
        assert_eq!(
            planned(
                AUTHORITY_CLAIMED,
                json!({ "itemId": "itm_1", "authorityRef": "hld_1", "operation": operation.clone() })
            ),
            advance,
            "{operation}"
        );
    }
    assert_eq!(
        planned(AUTHORITY_CLAIMED, json!({ "itemId": "itm_1" })),
        advance
    );
}

#[test]
fn a_hold_placement_claim_checks_its_hold() {
    assert_eq!(
        planned(
            AUTHORITY_CLAIMED,
            json!({ "itemId": "itm_1", "authorityRef": "hld_1", "operation": "hold-placement" })
        ),
        Plan::Claim {
            known: Statement {
                sql: HOLD_KNOWN_SQL,
                values: vec![s("hld_1"), s("itm_1")],
            },
            pending: Statement {
                sql: PENDING_CLAIM_SQL,
                values: vec![s("hld_1"), s("itm_1"), s("4")],
            },
            advance: Statement {
                sql: ADVANCE_SQL,
                values: vec![s("itm_1"), s("4")],
            },
        }
    );
}

#[test]
fn a_hold_is_placed_touched_and_ended() {
    assert_eq!(
        planned(
            HOLD_PLACED,
            json!({ "holdId": "hld_1", "itemId": "itm_1", "accountId": "acc_1", "quantity": 2 })
        ),
        Plan::Run(vec![
            Statement {
                sql: HOLD_PLACED_SQL,
                values: vec![s("hld_1"), s("itm_1"), s("acc_1"), s("2"), s(AT), s("4")],
            },
            Statement {
                sql: CLAIM_RESOLVED_SQL,
                values: vec![s("hld_1"), s("itm_1")],
            },
        ])
    );
    for kind in [HOLD_CONVERTED, HOLD_EXTENDED] {
        assert_eq!(
            planned(kind, json!({ "holdId": "hld_1" })),
            one(HOLD_TOUCHED_SQL, vec![s("hld_1"), s(AT), s("4")])
        );
    }
    assert_eq!(
        planned(
            HOLD_RELEASED,
            json!({ "holdId": "hld_1", "releasedAt": "2026-12-02T00:00:00Z", "expiredAt": "x" })
        ),
        one(
            HOLD_TERMINAL_SQL,
            vec![
                s("hld_1"),
                s("released"),
                s("2026-12-02T00:00:00Z"),
                s(AT),
                s("4")
            ]
        )
    );
    assert_eq!(
        planned(HOLD_EXPIRED, json!({ "holdId": "hld_1" })),
        one(
            HOLD_TERMINAL_SQL,
            vec![s("hld_1"), s("expired"), None, s(AT), s("4")]
        )
    );
    assert_eq!(
        planned(
            HOLD_CONSUMED,
            json!({ "holdId": "hld_1", "consumedAt": "2026-12-04T00:00:00Z", "releasedAt": "x" })
        ),
        one(
            HOLD_TERMINAL_SQL,
            vec![
                s("hld_1"),
                s("consumed"),
                s("2026-12-04T00:00:00Z"),
                s(AT),
                s("4")
            ]
        )
    );
}

#[test]
fn members_bind_as_node_postgres_sends_them() {
    // Missing and null members bind NULL; numbers and booleans their text.
    assert_eq!(
        planned(
            ITEM_CREATED,
            json!({ "itemId": 7, "accountId": null, "productId": true, "totalQuantity": "2" })
        ),
        one(
            ITEM_CREATED_SQL,
            vec![s("7"), None, None, s("true"), s("2"), s(AT), s("4")]
        )
    );
    // An array or object member stalls rather than bind a different text.
    for (kind, data, key) in [
        (ITEM_CREATED, json!({ "productId": ["p"] }), "productId"),
        (
            ITEM_ADJUSTED,
            json!({ "quantityDelta": { "n": 1 } }),
            "quantityDelta",
        ),
        (HOLD_PLACED, json!({ "holdId": [] }), "holdId"),
        (HOLD_RELEASED, json!({ "releasedAt": {} }), "releasedAt"),
        (
            AUTHORITY_CLAIMED,
            json!({ "operation": "hold-placement", "authorityRef": ["h"] }),
            "authorityRef",
        ),
    ] {
        assert_eq!(plan(&fact(kind, data)), Err(Stop::Bind(key)), "{kind}");
    }
    // A claim that is not a hold placement binds no authority.
    assert_eq!(
        planned(
            AUTHORITY_CLAIMED,
            json!({ "itemId": "itm_1", "authorityRef": ["h"] })
        ),
        one(ADVANCE_SQL, vec![s("itm_1"), s("4")])
    );
}

#[test]
fn other_types_pass_by() {
    for kind in ["inventory.item.archived", "inventory.hold.renewed"] {
        assert_eq!(plan(&fact(kind, json!(1))), Ok(None));
    }
}

#[test]
fn a_non_object_payload_stalls() {
    for kind in EVENT_TYPES {
        for payload in [json!(null), json!("x"), json!([1]), json!(3)] {
            assert_eq!(plan(&fact(kind, payload)), Err(Stop::Data));
        }
    }
}

use super::*;
use crate::tcgplayer::{By, CLEARED, CLOSE, CONNECTIONS, DELETES, KEPT, UNREAD_ORDERS};
use serde_json::{Value, json};

fn fact(kind: &str, stream: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: "2026-12-01T00:00:00.123Z".into(),
        occurred_at: "2026-11-30T00:00:00.000Z".into(),
        trace_id: None,
    }
}

/// The text with each run of white space as one space.
fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:identity:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:channels.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Channels' worker graph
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
    assert_eq!(s["handlerKind"], json!("reaction"));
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
    let handlers: Vec<&String> = s["handlers"].as_object().unwrap().keys().collect();
    assert_eq!(handlers, EVENT_TYPES);
}

/// Channels declares a replay-only reaction that owns no table, with no
/// revision of its own, and closes eBay's part before TCGplayer's.
#[test]
fn the_context_declares_the_reaction_and_its_reset() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["handlerKind"], json!("reaction"));
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sideEffectOnly"], json!(true));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(false));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let reactions: Vec<&Value> = context["eventReactions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["reactionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(reactions.len(), 1);
    assert!(reactions[0].get("subscriptionName").is_none());
    assert_eq!(reactions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(reactions[0]["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(reactions[0]["filterToEventTypes"], json!(true));
    assert!(reactions[0].get("streamPrefixes").is_none());
    let index = include_str!("../../../../../index.ts");
    for pinned in [
        "        \"identity.channel-account-closure\": () => buildAccountClosureReactions(services.closeAccountConnections),\n",
        "      closeAccountConnections: createAccountClosure({\n        db: pool,\n        parts: [createEbayAccountClosure, createTcgplayerAccountClosure].map((createPart) =>\n          createPart({ db: pool, connectionEpochs, connectorFeed, context: accountScopedWorkerContext }),\n        ),\n      }),\n",
    ] {
        assert_eq!(index.matches(pinned).count(), 1, "{pinned}");
    }
}

/// The incumbent's order of work, and which of its faults block a stream.
#[test]
fn the_closure_is_the_incumbents() {
    let handler = include_str!("../../account-closure.ts");
    assert_eq!(handler.matches("async (event)").count(), 1);
    assert!(handler.contains("      await close(extractIdFromStreamId(event.streamId, \"identity.account-\"), new Date(event.timing.recordedAt));\n"));
    let closure = flat(include_str!("../../../api/account-closure.ts"));
    for pinned in [
        "for (const part of parts) await part.refuse(db, accountId, closedAt);",
        "for (const part of parts) try { await part.clear(accountId); } catch (error) { faults.push(error); } if (!faults.length) return; const fault = faults.find((error) => !endsByItself(error)) ?? faults[0];",
        "assertOpaqueId(accountId, \"accountId\"); const parts = await unfinished(accountId); if (!parts.length) return;",
        "(error instanceof ChannelConnectionError && error.code === \"connection-change-pending\" && !error.permanent) || isConfigurationEpochWait(error);",
        "isWaiting(error) || isTransientProjectionError(error) || isPgRetryableTransientError(error);",
    ] {
        assert_eq!(closure.matches(pinned).count(), 1, "{pinned}");
    }
}

#[test]
fn the_tables_are_the_incumbents_in_its_order() {
    let source = include_str!("../../../api/tcgplayer.ts");
    let list = source
        .split_once("const deleted: readonly (readonly [table: string, scope: Scope])[] = [")
        .unwrap()
        .1
        .split_once("\n];\n")
        .unwrap()
        .0;
    let expected: Vec<String> = KEPT
        .iter()
        .map(|kept| {
            let scope = match (kept.by, kept.through) {
                (By::Account, None) => "account".to_owned(),
                (By::Connections, None) => "connections".to_owned(),
                (_, Some((column, parent))) => format!(
                    "{{ by: \"connections\", where: (value) => `{column} IN (SELECT {column} FROM {parent} WHERE ${{connections.where(value)}})`, }}"
                ),
            };
            format!("[\"{}\", {scope}]", kept.table)
        })
        .collect();
    let written = flat(list).replace("[ \"", "[\"").replace("}, ]", "}]");
    assert_eq!(written, format!("{},", expected.join(", ")));
    for scope in [
        "const account: Scope = { by: \"account\", where: (value) => `account_id=${value}` };",
        "const connections: Scope = { by: \"connections\", where: (value) => `connection_id=ANY(${value}::text[])` };",
    ] {
        assert!(source.contains(scope), "{scope}");
    }
}

#[test]
fn the_tcgplayer_statements_are_the_incumbents() {
    let source = include_str!("../../../api/tcgplayer.ts");
    for pinned in [CONNECTIONS, UNREAD_ORDERS] {
        assert_eq!(source.matches(pinned).count(), 1, "{pinned}");
    }
    let source = flat(source);
    for pinned in [
        "const { batchRows = 5_000, maxBatches = 200 } = deps;",
        "do { if (batches++ === maxBatches) throw createTransientProjectionError(\"Account closure has more TCGplayer data to delete.\");",
        "`DELETE FROM ${table} WHERE ctid=ANY(ARRAY( SELECT ctid FROM ${table} WHERE ${scope.where(\"$1\")} LIMIT ${batchRows}))`,",
        "} while (rows === batchRows);",
        "await reportUnreadOrders(ended); await deleteData(accountId, ended); if (faults.length) throw faults[0];",
        "refuse: closeTcgplayerSellerAccount,",
        "if (known.some((row) => !row.ended)) return false;",
        "`SELECT EXISTS (SELECT 1 FROM channel_tcgplayer_seller_binding_accounts WHERE account_id=$1 AND closed_at IS NOT NULL) ${deleted",
        "`AND NOT EXISTS (SELECT 1 FROM ${table} WHERE ${scope.where(scope.by === \"account\" ? \"$1\" : \"$2\")})`,",
    ] {
        assert_eq!(source.matches(pinned).count(), 1, "{pinned}");
    }
    let binding = include_str!("../../../../tcgplayer-orders/read-model/seller-binding.ts");
    let close = CLOSE.replace("$2::text::timestamptz", "$2");
    let pinned = format!(
        "  await lockTcgplayerSellerAccount(db, accountId);\n  await db.query(\n    \"{close}\",\n    [accountId, now],\n  );\n}}\n"
    );
    assert_eq!(binding.matches(&pinned).count(), 1);
}

#[test]
fn the_statements_are_put_together_from_the_tables() {
    assert_eq!(DELETES.len(), KEPT.len());
    assert_eq!(
        DELETES[1],
        (
            By::Connections,
            "DELETE FROM channel_inventory_snapshot_rows WHERE ctid=ANY(ARRAY(SELECT ctid FROM channel_inventory_snapshot_rows WHERE snapshot_id IN (SELECT snapshot_id FROM channel_inventory_snapshots WHERE connection_id=ANY($1::text[])) LIMIT $2))".to_owned()
        )
    );
    assert_eq!(
        DELETES[5],
        (
            By::Account,
            "DELETE FROM channel_order_history WHERE ctid=ANY(ARRAY(SELECT ctid FROM channel_order_history WHERE account_id=$1 LIMIT $2))".to_owned()
        )
    );
    assert!(CLEARED.starts_with("SELECT EXISTS (SELECT 1 FROM channel_tcgplayer_seller_binding_accounts WHERE account_id=$1 AND closed_at IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM channel_connector_inbound_payloads WHERE provider_event_id IN (SELECT provider_event_id FROM channel_connector_inbound_events WHERE connection_id=ANY($2::text[]))) AND NOT EXISTS ("));
    assert!(CLEARED.contains(
        " AND NOT EXISTS (SELECT 1 FROM channel_order_history_files WHERE account_id=$1) "
    ));
    assert!(CLEARED.ends_with(" AND NOT EXISTS (SELECT 1 FROM channel_ready_to_ship_canaries WHERE connection_id=ANY($2::text[])) AS cleared"));
    assert_eq!(CLEARED.matches("NOT EXISTS").count(), KEPT.len());
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_ebay_statements_are_the_incumbents() {
    use crate::postgres::ebay::*;
    let closed = include_str!("../../../../ebay-connection/read-model/closed-account.ts");
    for pinned in [CLEARED, LOCK_ACCOUNT, MARK_CLOSED] {
        assert_eq!(closed.matches(pinned).count(), 1, "{pinned}");
    }
    assert!(closed.contains("[\"channels.ebay-account:\" + accountId]"));
    let closure = include_str!("../../../../ebay-connection/api/account-closure.ts");
    let bindings = BINDINGS.to_owned() + "${lock ? \"FOR UPDATE\" : \"\"}`";
    for pinned in [
        bindings.as_str(),
        HOLD_ATTEMPTS,
        DROP_ATTEMPTS,
        DROP_SETUP,
        FORGET_CHECKS,
    ] {
        assert_eq!(closure.matches(pinned).count(), 1, "{pinned}");
    }
    assert_eq!(LOCKED_BINDINGS, BINDINGS.to_owned() + "FOR UPDATE");
    let closure = flat(closure);
    let order = [
        HOLD_ATTEMPTS,
        "await lockEbayAccount(db, accountId); await markEbayAccountClosed(db, accountId);",
        DROP_ATTEMPTS,
        "await deps.connectionEpochs.transaction(",
        "if (!targets.includes(connectionId)) throw new ChannelConnectionError(\"connection-change-pending\");",
        "await forgetEbaySeller(db, row.binding_id);",
        DROP_SETUP,
        FORGET_CHECKS,
    ];
    let mut rest = closure.as_str();
    for next in order {
        rest = rest.split_once(next).expect(next).1;
    }
}

#[test]
fn a_closure_is_of_the_streams_account() {
    // The payload's own account is not read.
    let row = fact(
        CLOSED,
        "identity.account-acc_1",
        json!({ "accountId": "acc_other" }),
    );
    assert_eq!(closed_account(&row), Ok(Some("acc_1")));
    let longest = "é".repeat(128);
    let row = fact(CLOSED, &format!("identity.account-{longest}"), json!({}));
    assert_eq!(closed_account(&row), Ok(Some(longest.as_str())));
}

#[test]
fn another_stream_throws_and_a_non_object_payload_stalls() {
    let too_long = format!("identity.account-{}", "a".repeat(129));
    for stream in ["identity.user-usr_1", "identity.account-", &too_long, ""] {
        assert_eq!(
            closed_account(&fact(CLOSED, stream, json!({}))),
            Err(Stop::Poison)
        );
    }
    for payload in [json!(null), json!("x"), json!([1]), json!(3)] {
        assert_eq!(
            closed_account(&fact(CLOSED, "identity.user-usr_1", payload)),
            Err(Stop::Data)
        );
    }
}

#[test]
fn other_types_pass_by() {
    for kind in ["identity.account.suspended", "identity.account.reactivated"] {
        assert_eq!(
            closed_account(&fact(kind, "identity.account-acc_1", json!(1))),
            Ok(None)
        );
    }
}

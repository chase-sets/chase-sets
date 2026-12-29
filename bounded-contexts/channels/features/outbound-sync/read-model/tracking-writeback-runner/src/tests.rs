use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const PAGE: &str = "https://track.easypost.com/abc";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "fulfillment.channel-package-pkg_1".into(),
        version: 3,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

/// `base` with `over`'s members, where null removes one.
fn with(mut base: Value, over: Value) -> Value {
    let members = base.as_object_mut().unwrap();
    for (key, value) in over.as_object().unwrap() {
        if value.is_null() {
            members.remove(key);
        } else {
            members.insert(key.clone(), value.clone());
        }
    }
    base
}

fn member(over: Value) -> Value {
    with(
        json!({
            "recordId": "rec_1", "externalOrderReference": "ORD-1", "connectionId": "con_1",
            "providerKey": "tcgplayer", "kind": "tracking", "attemptKey": "try_1", "state": "pending",
            "lines": []
        }),
        over,
    )
}

fn ebay(over: Value) -> Value {
    with(
        member(json!({
            "providerKey": "ebay", "connectionId": "con_e", "externalOrderReference": "12-345",
            "lines": [{ "lineId": "[\"ebay-order-line/v1\",\"12-345\",\"77\"]", "packedQuantity": 2 }]
        })),
        over,
    )
}

fn package(members: Value, over: Value) -> Value {
    with(
        json!({
            "packageId": "pkg_1", "sellerAccountId": "acc_1", "occurredAt": AT, "labelReference": "lbl_1",
            "trackingIdentifier": "9400 1", "publicTrackingUrl": PAGE, "carrierName": "USPS",
            "providerMode": "production", "members": members
        }),
        over,
    )
}

fn retry(over: Value) -> Value {
    with(
        json!({
            "packageId": "pkg_1", "sellerAccountId": "acc_1", "occurredAt": AT, "labelReference": "lbl_1",
            "trackingIdentifier": "9400 1", "publicTrackingUrl": PAGE, "carrierName": "UPS",
            "recordId": "rec_1", "externalOrderReference": "ORD-1", "connectionId": "con_1",
            "providerKey": "tcgplayer", "kind": "tracking", "attemptKey": "try_2"
        }),
        over,
    )
}

fn sent(members: Value, over: Value) -> Result<Vec<Told>, Stop> {
    plan(&fact(DISPATCHED, package(members, over)))
}

fn again(over: Value) -> Result<Vec<Told>, Stop> {
    plan(&fact(RETRY_QUEUED, retry(over)))
}

fn one(told: Result<Vec<Told>, Stop>) -> Told {
    let mut told = told.unwrap();
    assert_eq!(told.len(), 1);
    told.remove(0)
}

fn binds(statement: &Statement) -> Vec<&str> {
    statement
        .values
        .iter()
        .map(|value| value.as_deref().unwrap_or("NULL"))
        .collect()
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:fulfillment:v1"));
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
    let handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(handlers, EVENT_TYPES);
}

/// Channels declares a replay-only group over the two tables, with no
/// revision of its own, and registers the incumbent's handlers.
#[test]
fn the_context_declares_the_subscription_reset_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let named = |list: &str| -> Value {
        let mut found: Vec<Value> = context[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g["projectionName"] == json!(PROJECTION))
            .cloned()
            .collect();
        assert_eq!(found.len(), 1, "{list}");
        found.remove(0)
    };
    let group = named("projectionGroups");
    assert_eq!(group["resetStrategy"], json!("replay-only"));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(group["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(group["requiredDuringBootstrap"], json!(true));
    assert!(group.get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let subscription = named("eventSubscriptions");
    // No explicit name: the worker derives it from the target and projection.
    assert!(subscription.get("subscriptionName").is_none());
    assert_eq!(subscription["sourceContextName"], json!(REPLAY.source));
    assert_eq!(subscription["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(subscription["filterToEventTypes"], json!(true));
    assert!(subscription.get("streamPrefixes").is_none());
    let index = include_str!("../../../../../index.ts");
    assert_eq!(
        index
            .matches("        \"fulfillment.channel-tracking-writeback\": () => buildTrackingWriteBackProjectionHandlers(services.db),\n")
            .count(),
        1
    );
}

fn pinned(source: &str, texts: &[(&str, usize)]) {
    for (text, count) in texts {
        assert_eq!(source.matches(text).count(), *count, "{text}");
    }
}

/// The incumbent's handlers: whom they tell, and in what order they ask.
#[test]
fn the_handlers_are_the_incumbent_text() {
    pinned(
        include_str!("../../tracking-writeback-projection.ts"),
        &[
            (
                "      if (data.providerMode !== \"production\") return;\n",
                1,
            ),
            (
                "        data.carrierName && ebayCarriers.includes(data.carrierName as EbayCarrier)\n",
                1,
            ),
            (
                "        if (member.state !== \"pending\" || !member.connectionId) continue;\n",
                1,
            ),
            (
                "        if (member.providerKey === \"ebay\" && member.kind === \"tracking\" && carrier && data.trackingIdentifier)\n",
                1,
            ),
            (
                "            lines: ebayShippedLines(member.externalOrderReference, member.lines),\n",
                1,
            ),
            (
                "        if (member.providerKey !== \"tcgplayer\") continue;\n        if (member.kind === \"shipped-no-tracking\") {\n",
                1,
            ),
            (
                "        if (!carrier || !data.trackingIdentifier) continue;\n",
                1,
            ),
            ("      if (data.kind === \"shipped-no-tracking\") {\n", 1),
            (
                "      if (!data.carrierName || !ebayCarriers.includes(data.carrierName as EbayCarrier) || !data.trackingIdentifier)\n        return;\n",
                1,
            ),
            ("      if (data.providerKey === \"ebay\") {\n", 1),
            ("      if (data.providerKey !== \"tcgplayer\") return;\n", 1),
            ("queueEbayShipment(db, {", 2),
            ("enqueueTrackingWriteBack(db, {", 4),
            ("publicUrl: data.publicTrackingUrl ?? null,", 4),
            ("              version: 2,\n", 1),
            ("            version: 2,\n", 2),
            ("version: 1 as const,", 2),
            (
                "        enabled: row?.enabled ?? true,\n        template: row?.template ?? defaultShippedMessageTemplate,\n",
                1,
            ),
            ("  if (sent.rows[0]) return null;\n", 1),
            (MESSAGE_LOCK_SQL, 1),
            (MESSAGE_SENT_SQL, 1),
            (MESSAGE_SETTING_SQL, 1),
            ("db.query", 3),
        ],
    );
}

#[test]
fn the_inserts_are_the_incumbent_text() {
    pinned(
        include_str!("../../../api/tracking-writeback.ts"),
        &[
            (WRITE_BACK_SQL, 1),
            (
                "input.kind === \"ship-without-tracking\" ? shipWithoutTrackingOperationKind : trackingWriteBackOperationKind}\\0${input.connectionId}\\0${input.attemptKey}`,\n",
                1,
            ),
            ("    .slice(0, 40)}`;\n", 1),
            (
                "      JSON.stringify(input.payload),\n      payloadDigest(input.payload),\n      input.at,\n",
                1,
            ),
        ],
    );
    pinned(
        include_str!("../../../../ebay-orders/read-model/shipped.ts"),
        &[
            (SHIPMENT_SQL, 1),
            ("      deriveTrackingWriteBackOperationId(shipped),\n", 1),
            ("      JSON.stringify(shipped.lines ?? []),\n", 1),
        ],
    );
}

#[test]
fn the_rules_are_the_incumbent_text() {
    pinned(
        include_str!("../../../domain/tracking-writeback-codec.ts"),
        &[
            (&format!("OperationKind = \"{TRACKING_KIND}\" as const"), 1),
            (&format!("OperationKind = \"{UNTRACKED_KIND}\" as const"), 1),
            (
                "trackingCarriers = [\"USPS\", \"UPS\", \"FedEx\"] as const",
                1,
            ),
            (
                "  if (typeof value !== \"string\" || value.length < 1 || value.length > 512) invalid();\n",
                1,
            ),
            ("value.length > 2048) return false;\n", 1),
            ("  if (row.version === 2) assertShippedMessage(row);\n", 1),
            (
                &format!(
                    "      url.protocol === \"https:\" && !url.username && !url.password && !url.port && url.hostname === \"{TRACKING_HOST}\"\n"
                ),
                1,
            ),
        ],
    );
    pinned(
        include_str!("../../../../ebay-orders/domain/shipped.ts"),
        &[
            ("ebayCarriers = [\"USPS\", \"UPS\", \"FedEx\"] as const", 1),
            (
                "    .filter((line) => line.packedQuantity > 0)\n    .map((line) => ({ lineItemId: ebayLineItemOf(orderId, line.lineId), quantity: line.packedQuantity }));\n",
                1,
            ),
            ("line.lineItemId !== null) ? lines : [];\n", 1),
        ],
    );
    pinned(
        include_str!("../../../../ebay-orders/domain/orders.ts"),
        &[
            (
                &format!("const ebayLineIdentity = \"{EBAY_LINE_IDENTITY}\";\n"),
                1,
            ),
            (
                "    return version === ebayLineIdentity && order === orderId && typeof lineItemId === \"string\" ? lineItemId : null;\n",
                1,
            ),
        ],
    );
    pinned(
        include_str!("../../../domain/shipped-message.ts"),
        &[
            ("renderedShippedMessageMaxLength = 512;\n", 1),
            ("  if (!setting.enabled) return", 1),
            (
                "  const message = setting.template.replace(\"{trackingLink}\", publicUrl);\n  if (!message.includes(publicUrl) || message.length > renderedShippedMessageMaxLength)\n",
                1,
            ),
        ],
    );
    pinned(
        include_str!("../../../../listing-composition/domain/shipped-message.ts"),
        &[
            (
                &format!("defaultShippedMessageTemplate = \"{DEFAULT_TEMPLATE}\";\n"),
                1,
            ),
            ("shippedMessageMaxLength = 400;\n", 1),
            (
                "  if (normalized.includes(\"<\") || normalized.includes(\">\")) invalid();\n",
                1,
            ),
            (
                "  if (rest === normalized || rest.includes(\"{\") || rest.includes(\"}\")) invalid();\n",
                1,
            ),
        ],
    );
}

/// The id and digest here are the incumbent's own output for this payload, as
/// are the letter's below.
#[test]
fn a_tracked_order_becomes_a_write_back() {
    let Told::Tcgplayer(told) = one(sent(json!([member(json!({}))]), json!({}))) else {
        panic!("not TCGplayer")
    };
    let message = shipped_message(true, DEFAULT_TEMPLATE, told.url.as_deref()).unwrap();
    assert_eq!(
        message,
        format!("Your order has shipped. Track it here: {PAGE}")
    );
    let statement = told.statement("tnt_1", Some(&message)).unwrap();
    assert_eq!(statement.sql, WRITE_BACK_SQL);
    assert_eq!(
        binds(&statement),
        [
            "ctw_5c5c7197fede764612e03cb022b9605a212c6e58",
            "con_1",
            "tnt_1",
            "acc_1",
            "pkg_1",
            "rec_1",
            "ORD-1",
            TRACKING_KIND,
            r#"{"kind":"tracking-writeback","version":1,"connectionId":"con_1","packageId":"pkg_1","recordId":"rec_1","externalOrderReference":"ORD-1","providerKey":"tcgplayer","carrier":"USPS","trackingIdentifier":"9400 1","labelReference":"lbl_1","attemptKey":"try_1","publicUrl":"https://track.easypost.com/abc","shippedMessage":"Your order has shipped. Track it here: https://track.easypost.com/abc"}"#,
            "97719a13140a3da5d4f6740f4ae245fc5e507b4d98d563df5bb7ecff54a908a5",
            AT,
        ]
    );
}

#[test]
fn a_letter_becomes_a_write_back_without_tracking() {
    // It needs no carrier or tracking number, and its page is optional.
    let letter = |page: Value| {
        let mut data = package(
            json!([member(json!({ "kind": "shipped-no-tracking" }))]),
            json!({ "carrierName": null, "trackingIdentifier": null }),
        );
        data["publicTrackingUrl"] = page;
        plan(&fact(DISPATCHED, data))
    };
    let message = format!("Your order has shipped. Track it here: {PAGE}");
    for (page, message, end, digest) in [
        (
            json!(PAGE),
            Some(message.as_str()),
            r#""publicUrl":"https://track.easypost.com/abc","shippedMessage":"Your order has shipped. Track it here: https://track.easypost.com/abc"}"#,
            "8533abea95c5ba4aa19631f3871cfeb041353285444bef08a77897cdbb2c6796",
        ),
        (
            json!(PAGE),
            None,
            r#""publicUrl":"https://track.easypost.com/abc","shippedMessage":null}"#,
            "4002ef5605a97bb7dc42be82510baa538adba8ad820cf69eddb4f826a34cc5a8",
        ),
        (
            json!(null),
            None,
            r#""publicUrl":null,"shippedMessage":null}"#,
            "9c2bdb5d6d64051f9ca53a1240145aab1830aa0e9438d09189743183a683ad87",
        ),
    ] {
        let Told::Tcgplayer(told) = one(letter(page)) else {
            panic!("not TCGplayer")
        };
        assert!(told.tracking.is_none());
        let statement = told.statement("tnt_1", message).unwrap();
        let payload = format!(
            r#"{{"kind":"ship-without-tracking","version":2,"connectionId":"con_1","packageId":"pkg_1","recordId":"rec_1","externalOrderReference":"ORD-1","providerKey":"tcgplayer","labelReference":"lbl_1","attemptKey":"try_1",{end}"#
        );
        assert_eq!(
            binds(&statement)[7..],
            [UNTRACKED_KIND, payload.as_str(), digest, AT]
        );
        assert_eq!(
            binds(&statement)[0],
            "ctw_a3890980359afa020958d8f0b6905945981d4548"
        );
    }
    // A page that is not EasyPost's throws, as a parcel's does.
    for page in [
        json!("nope"),
        json!(""),
        json!(false),
        json!("https://example.com/abc"),
    ] {
        assert_eq!(letter(page.clone()), Err(Stop::Poison), "{page}");
    }
}

#[test]
fn a_tracked_ebay_order_becomes_a_shipment() {
    let Told::Ebay(told) = one(sent(json!([ebay(json!({}))]), json!({}))) else {
        panic!("not eBay")
    };
    let statement = told.statement("tnt_1");
    assert_eq!(statement.sql, SHIPMENT_SQL);
    assert_eq!(
        binds(&statement),
        [
            "ctw_a384842a009d5ae851a7b7aa2917479bdcec4136",
            "tnt_1",
            "acc_1",
            "con_e",
            "pkg_1",
            "rec_1",
            "12-345",
            "lbl_1",
            "try_1",
            "USPS",
            "9400 1",
            AT,
            r#"[{"lineItemId":"77","quantity":2}]"#,
        ]
    );
    // A member the package lacks binds NULL, which the table refuses.
    let Told::Ebay(told) = one(sent(
        json!([ebay(json!({ "recordId": null, "attemptKey": 7 }))]),
        json!({ "labelReference": null, "sellerAccountId": true }),
    )) else {
        panic!("not eBay")
    };
    let statement = told.statement("tnt_1");
    assert_eq!(
        binds(&statement)[2..9],
        ["true", "con_e", "pkg_1", "NULL", "12-345", "NULL", "7"]
    );
}

#[test]
fn a_package_names_each_waiting_order_in_turn() {
    let told = sent(
        json!([
            member(json!({ "attemptKey": "a" })),
            ebay(json!({ "attemptKey": "b" })),
            member(json!({ "attemptKey": "c", "kind": "shipped-no-tracking" })),
        ]),
        json!({}),
    )
    .unwrap();
    assert!(matches!(
        told[..],
        [Told::Tcgplayer(_), Told::Ebay(_), Told::Tcgplayer(_)]
    ));
}

#[test]
fn an_order_no_channel_waits_for_is_passed_by() {
    let none = |members: Value, over: Value| {
        assert_eq!(
            sent(members.clone(), over.clone()),
            Ok(vec![]),
            "{members} {over}"
        );
    };
    let one = |over: Value| json!([member(over)]);
    none(one(json!({})), json!({ "providerMode": "test" }));
    none(
        one(json!({})),
        json!({ "providerMode": null, "members": null }),
    );
    none(one(json!({ "state": "not-sent" })), json!({}));
    none(one(json!({ "connectionId": null })), json!({}));
    none(one(json!({ "connectionId": "" })), json!({}));
    none(one(json!({ "connectionId": 0 })), json!({}));
    none(one(json!({ "providerKey": null })), json!({}));
    none(one(json!({ "providerKey": "shopify" })), json!({}));
    none(json!(["pending", 4, true, []]), json!({}));
    none(json!("text"), json!({}));
    none(
        json!([ebay(json!({ "kind": "shipped-no-tracking" }))]),
        json!({}),
    );
    for over in [
        json!({ "carrierName": "DHL" }),
        json!({ "carrierName": "usps" }),
        json!({ "carrierName": null }),
        json!({ "carrierName": ["USPS"] }),
        json!({ "trackingIdentifier": "" }),
        json!({ "trackingIdentifier": null }),
    ] {
        none(
            json!([member(json!({})), ebay(json!({ "lines": null }))]),
            over,
        );
    }
}

#[test]
fn a_retry_tells_its_own_channel() {
    let Told::Tcgplayer(told) = one(again(json!({}))) else {
        panic!("not TCGplayer")
    };
    assert_eq!(told.tracking.as_ref().unwrap().carrier, "UPS");
    let Told::Ebay(told) = one(again(json!({ "providerKey": "ebay" }))) else {
        panic!("not eBay")
    };
    assert_eq!(binds(&told.statement("tnt_1"))[12], "[]");
    // The untracked one is written before its channel is asked.
    for channel in ["tcgplayer", "ebay", "other"] {
        let over =
            json!({ "providerKey": channel, "kind": "shipped-no-tracking", "carrierName": null });
        assert!(matches!(one(again(over)), Told::Tcgplayer(told) if told.tracking.is_none()));
    }
    for over in [
        json!({ "providerKey": "other" }),
        json!({ "carrierName": "DHL" }),
        json!({ "carrierName": null }),
        json!({ "trackingIdentifier": null }),
    ] {
        assert_eq!(again(over.clone()), Ok(vec![]), "{over}");
    }
}

#[test]
fn what_the_incumbent_throws_on_quarantines() {
    let long = "x".repeat(513);
    for over in [
        json!({ "recordId": null }),
        json!({ "recordId": "" }),
        json!({ "recordId": 4 }),
        json!({ "recordId": long }),
        json!({ "connectionId": 4 }),
        json!({ "externalOrderReference": ["x"] }),
        json!({ "attemptKey": null }),
    ] {
        assert_eq!(
            sent(json!([member(over.clone())]), json!({})),
            Err(Stop::Poison),
            "{over}"
        );
        assert_eq!(again(over.clone()), Err(Stop::Poison), "{over}");
    }
    for over in [
        json!({ "packageId": null }),
        json!({ "labelReference": "" }),
        json!({ "trackingIdentifier": 9400 }),
        json!({ "publicTrackingUrl": "" }),
        json!({ "publicTrackingUrl": "http://track.easypost.com/abc" }),
        json!({ "publicTrackingUrl": "https://track.easypost.com.example/abc" }),
        json!({ "publicTrackingUrl": 1 }),
    ] {
        assert_eq!(
            sent(json!([member(json!({}))]), over.clone()),
            Err(Stop::Poison),
            "{over}"
        );
        assert_eq!(again(over.clone()), Err(Stop::Poison), "{over}");
    }
    for members in [
        json!({ "0": member(json!({})) }),
        json!(4),
        json!([ebay(json!({ "lines": null }))]),
        json!([ebay(json!({ "lines": { "length": 0 } }))]),
        json!([ebay(json!({ "lines": [null] }))]),
    ] {
        assert_eq!(
            sent(members.clone(), json!({})),
            Err(Stop::Poison),
            "{members}"
        );
    }
    assert_eq!(sent(json!(null), json!({})), Err(Stop::Poison));
    // A null among the orders throws even after one that would be told.
    let nulls = json!([member(json!({})), null]);
    assert_eq!(sent(nulls, json!({})), Err(Stop::Poison));
    // The text limit counts UTF-16 units.
    let wide = "\u{1f0cf}".repeat(256);
    assert!(again(json!({ "recordId": wide })).is_ok());
    let wide = "\u{1f0cf}".repeat(257);
    assert_eq!(again(json!({ "recordId": wide })), Err(Stop::Poison));
}

#[test]
fn what_javascript_would_coerce_stalls() {
    for (member, name) in [
        (ebay(json!({ "connectionId": ["c"] })), "connectionId"),
        (ebay(json!({ "recordId": { "a": 1 } })), "recordId"),
        (ebay(json!({ "attemptKey": ["a"] })), "attemptKey"),
        (
            ebay(json!({ "lines": [{ "lineId": "x", "packedQuantity": "2" }] })),
            "packedQuantity",
        ),
        (
            ebay(json!({ "lines": [{ "lineId": ["x"], "packedQuantity": 2 }] })),
            "lineId",
        ),
    ] {
        assert_eq!(sent(json!([member]), json!({})), Err(Stop::Coercion(name)));
    }
    assert_eq!(
        again(json!({ "sellerAccountId": ["acc_1"] })),
        Err(Stop::Coercion("sellerAccountId"))
    );
    assert_eq!(
        again(json!({ "occurredAt": { "at": AT } })),
        Err(Stop::Coercion("occurredAt"))
    );
}

/// What a package held: every packed line as eBay names it, or none of them.
#[test]
fn packed_lines_are_named_together_or_not_at_all() {
    let id = |order: &str, item: &str| format!(r#"["ebay-order-line/v1","{order}","{item}"]"#);
    let named = |lines: Value| shipped_lines(&ebay(json!({ "lines": lines }))).unwrap();
    let line = |id: Value, quantity: Value| json!({ "lineId": id, "packedQuantity": quantity });
    let good = line(json!(id("12-345", "77")), json!(2));
    assert_eq!(named(json!([])), "[]");
    assert_eq!(
        named(json!([
            good,
            line(json!("unnamed"), json!(0)),
            line(json!("unnamed"), json!(-1)),
            line(json!("unnamed"), json!(false)),
            line(json!("unnamed"), json!(null)),
            { "lineId": "unnamed" },
            "text",
            line(json!(id("12-345", "78")), json!(1.5)),
        ])),
        r#"[{"lineItemId":"77","quantity":2},{"lineItemId":"78","quantity":1.5}]"#
    );
    for other in [
        json!(id("12-999", "77")),
        json!(r#"["ebay-order-line/v2","12-345","77"]"#),
        json!(r#"["ebay-order-line/v1","12-345",77]"#),
        json!(r#"["ebay-order-line/v1","12-345"]"#),
        json!(r#"{"0":"ebay-order-line/v1"}"#),
        json!(r#""text""#),
        json!("tcg-1"),
        json!(4),
        json!(null),
        json!({}),
    ] {
        assert_eq!(
            named(json!([good, line(other.clone(), json!(1))])),
            "[]",
            "{other}"
        );
    }
}

#[test]
fn a_message_needs_its_link_and_a_sound_template() {
    let say = |template: &str| shipped_message(true, template, Some(PAGE));
    assert_eq!(
        say("Track {trackingLink}!").unwrap(),
        format!("Track {PAGE}!")
    );
    // The limits are the trimmed template's; the message keeps the space.
    assert_eq!(say(" {trackingLink} ").unwrap(), format!(" {PAGE} "));
    for broken in [
        "",
        "no link",
        "{trackingLink} {trackingLink}",
        "{name} {trackingLink}",
        "{trackingLink} }",
        "<b>{trackingLink}</b>",
    ] {
        assert_eq!(say(broken), None, "{broken}");
    }
    let padded = |length: usize| format!("{}{LINK}", "x".repeat(length - LINK.len()));
    assert!(say(&padded(400)).is_some());
    assert_eq!(say(&padded(401)), None);
    assert_eq!(shipped_message(false, DEFAULT_TEMPLATE, Some(PAGE)), None);
    assert_eq!(shipped_message(true, DEFAULT_TEMPLATE, None), None);
    // The rendered message has its own limit.
    let link = |length: usize| format!("{PAGE}{}", "y".repeat(length - PAGE.len()));
    assert!(shipped_message(true, &padded(400), Some(&link(126))).is_some());
    assert_eq!(shipped_message(true, &padded(400), Some(&link(127))), None);
}

/// `String.prototype.replace` reads these patterns in the link.
#[test]
fn a_link_with_a_dollar_pattern_is_replaced_as_javascript_does() {
    let render = |link: &str| with_link("a {trackingLink} b", link);
    assert_eq!(render("$$"), "a $ b");
    assert_eq!(render("$&"), "a {trackingLink} b");
    assert_eq!(render("$`"), "a a  b");
    assert_eq!(render("$'"), "a  b b");
    assert_eq!(render("x$1$<n>$"), "a x$1$<n>$ b");
    assert_eq!(render("$$$"), "a $$ b");
    // One the pattern changed is not the link any more, so nothing is sent.
    let changed = format!("{PAGE}?a=$$");
    assert_eq!(
        shipped_message(true, DEFAULT_TEMPLATE, Some(&changed)),
        None
    );
    let kept = format!("{PAGE}?a=$1");
    assert!(shipped_message(true, DEFAULT_TEMPLATE, Some(&kept)).is_some());
}

/// `publicTrackingUrl` admits a raw angle bracket; the message check does not.
#[test]
fn a_link_that_brings_an_angle_bracket_throws_only_when_messaged() {
    for kind in ["tracking", "shipped-no-tracking"] {
        let over = json!({ "publicTrackingUrl": format!("{PAGE}?<b>"), "kind": kind });
        let Told::Tcgplayer(told) = one(again(over)) else {
            panic!("not TCGplayer")
        };
        let message = shipped_message(true, DEFAULT_TEMPLATE, told.url.as_deref()).unwrap();
        assert_eq!(told.statement("tnt_1", Some(&message)), Err(Stop::Poison));
        assert!(told.statement("tnt_1", None).is_ok());
    }
}

#[test]
fn a_page_is_easyposts_own_over_https() {
    for page in [
        PAGE,
        "HTTPS://TRACK.easypost.com:443/x",
        "https://@track.easypost.com/x",
    ] {
        assert!(public_page(page), "{page}");
    }
    for page in [
        "",
        "/abc",
        "http://track.easypost.com/x",
        "https://track.easypost.com:8443/x",
        "https://u@track.easypost.com/x",
        "https://:p@track.easypost.com/x",
        "https://easypost.com/x",
    ] {
        assert!(!public_page(page), "{page}");
    }
    let long = |length: usize| format!("{PAGE}{}", "z".repeat(length - PAGE.len()));
    assert!(public_page(&long(2048)));
    assert!(!public_page(&long(2049)));
}

#[test]
fn other_types_pass_by_and_a_non_object_stalls() {
    assert_eq!(
        plan(&fact("fulfillment.channel-package.created", json!(1))),
        Ok(vec![])
    );
    for payload in [json!(null), json!("x"), json!([1]), json!(3)] {
        for kind in EVENT_TYPES {
            assert_eq!(plan(&fact(kind, payload.clone())), Err(Stop::Data));
        }
    }
}

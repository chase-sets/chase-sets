use crate::write_back::{Ended, WriteBack};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

const AT: &str = "2026-12-01T00:00:00.000Z";
const PAGE: &str = "https://track.easypost.com/abc";

/// A row whose digest is right for `payload`.
fn row(kind: &str, payload: Value) -> Map<String, Value> {
    // serde_json keeps an object's members in code-unit order.
    let digest = Sha256::digest(payload.to_string().as_bytes());
    let digest: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    let row = json!({
        "operation_id": "ctw_1", "connection_id": "con_1", "tenant_id": "ten_1",
        "seller_account_id": "acc_1", "package_id": "pkg_1", "record_id": "rec_1",
        "external_order_reference": "ORD-1", "operation_kind": kind,
        "payload": payload, "payload_digest": digest,
    });
    row.as_object().unwrap().clone()
}

fn tracked(over: Value) -> Value {
    with(
        json!({
            "kind": "tracking-writeback", "version": 1, "connectionId": "con_1", "packageId": "pkg_1",
            "recordId": "rec_1", "externalOrderReference": "ORD-1", "providerKey": "tcgplayer",
            "carrier": "USPS", "trackingIdentifier": "9400 1", "labelReference": "lbl_1",
            "attemptKey": "try_1", "publicUrl": PAGE, "shippedMessage": format!("Shipped: {PAGE}"),
        }),
        over,
    )
}

fn untracked(over: Value) -> Value {
    with(
        json!({
            "kind": "ship-without-tracking", "version": 1, "connectionId": "con_1", "packageId": "pkg_1",
            "recordId": "rec_1", "externalOrderReference": "ORD-1", "providerKey": "tcgplayer",
            "labelReference": "lbl_1", "attemptKey": "try_1", "shippedMessage": null,
        }),
        over,
    )
}

/// A letter that can have a message for its buyer.
fn messaged(over: Value) -> Value {
    let second = json!({ "version": 2, "publicUrl": PAGE, "shippedMessage": format!("Track: {PAGE}") });
    untracked(with(second, over))
}

fn with(mut base: Value, over: Value) -> Value {
    let members = base.as_object_mut().unwrap();
    members.extend(over.as_object().unwrap().clone());
    base
}

fn read(kind: &str, payload: Value) -> Option<WriteBack> {
    WriteBack::read(&row(kind, payload))
}

const TRACKING: &str = "tcgplayer-tracking-writeback";
const UNTRACKED: &str = "tcgplayer-ship-without-tracking";

#[test]
fn an_ended_write_back_is_reported_once_to_its_own_stream() {
    let write_back = read(TRACKING, tracked(json!({}))).unwrap();
    assert_eq!(write_back.stream(), "channels.tracking-writeback-ctw_1");
    assert_eq!(
        write_back.reported(Ended::LeaseExpired, AT),
        json!({
            "operationId": "ctw_1", "connectionId": "con_1", "sellerAccountId": "acc_1",
            "packageId": "pkg_1", "recordId": "rec_1", "externalOrderReference": "ORD-1",
            "labelReference": "lbl_1", "attemptKey": "try_1", "kind": "tracking",
            "state": "unknown", "reason": "lease-expired", "occurredAt": AT,
        })
    );
    let letter = read(UNTRACKED, untracked(json!({}))).unwrap();
    let told = letter.reported(Ended::NotConnected, AT);
    assert_eq!(told["kind"], "shipped-no-tracking");
    assert_eq!(told["state"], "rejected");
    assert_eq!(told["reason"], "not-connected");
    // Its message is no part of that.
    let second = read(UNTRACKED, messaged(json!({}))).unwrap();
    assert_eq!(second.reported(Ended::NotConnected, AT), told);
}

#[test]
fn a_row_the_codec_does_not_admit_is_refused() {
    for over in [
        json!({ "publicUrl": null, "shippedMessage": null }),
        json!({ "shippedMessage": null }),
        json!({ "carrier": "FedEx" }),
    ] {
        assert!(read(TRACKING, tracked(over.clone())).is_some(), "{over}");
    }
    for over in [
        json!({ "extra": 1 }),
        json!({ "version": 2 }),
        json!({ "carrier": "DHL" }),
        json!({ "providerKey": "ebay" }),
        json!({ "trackingIdentifier": "" }),
        json!({ "attemptKey": "a".repeat(513) }),
        json!({ "publicUrl": "http://track.easypost.com/abc" }),
        json!({ "publicUrl": null }),
        json!({ "shippedMessage": "Shipped" }),
        json!({ "shippedMessage": format!("<b>{PAGE}") }),
        json!({ "shippedMessage": format!("{PAGE} {}", "a".repeat(512)) }),
        json!({ "kind": "ship-without-tracking" }),
    ] {
        assert!(read(TRACKING, tracked(over.clone())).is_none(), "{over}");
    }
    assert!(read(UNTRACKED, untracked(json!({ "shippedMessage": PAGE }))).is_none());
    assert!(read(UNTRACKED, untracked(json!({ "carrier": "USPS" }))).is_none());
    assert!(read(UNTRACKED, tracked(json!({}))).is_none());
    assert!(read("order-pull", untracked(json!({}))).is_none());
}

#[test]
fn a_letter_has_a_message_only_in_its_second_version() {
    let long = |units: usize| format!("{PAGE}{}", "a".repeat(units - PAGE.len()));
    let cards = (512 - PAGE.len()) / 2;
    let carded = |cards: usize| format!("{PAGE}{}", "\u{1f0cf}".repeat(cards));
    for over in [
        json!({}),
        json!({ "version": 2.0 }),
        json!({ "shippedMessage": null }),
        json!({ "publicUrl": null, "shippedMessage": null }),
        json!({ "shippedMessage": PAGE }),
        json!({ "shippedMessage": long(512) }),
        // A character of two halves counts twice.
        json!({ "shippedMessage": carded(cards) }),
        json!({ "publicUrl": "https://track.easypost.com:443/abc", "shippedMessage": null }),
    ] {
        assert!(read(UNTRACKED, messaged(over.clone())).is_some(), "{over}");
    }
    for over in [
        json!({ "version": 1 }),
        json!({ "version": 3 }),
        json!({ "version": "2" }),
        json!({ "version": null }),
        json!({ "publicUrl": null }),
        json!({ "publicUrl": "https://evil.example/abc", "shippedMessage": null }),
        json!({ "publicUrl": "https://track.easypost.com:8443/abc", "shippedMessage": null }),
        json!({ "publicUrl": "https://me@track.easypost.com/abc", "shippedMessage": null }),
        json!({ "publicUrl": "", "shippedMessage": null }),
        json!({ "publicUrl": 1, "shippedMessage": null }),
        json!({ "shippedMessage": "" }),
        json!({ "shippedMessage": "Your letter is on its way" }),
        json!({ "shippedMessage": format!("<b>{PAGE}") }),
        json!({ "shippedMessage": format!("{PAGE}>") }),
        json!({ "shippedMessage": long(513) }),
        json!({ "shippedMessage": carded(cards + 1) }),
        json!({ "shippedMessage": true }),
        json!({ "labelReference": "" }),
        json!({ "carrier": "USPS" }),
    ] {
        assert!(read(UNTRACKED, messaged(over.clone())).is_none(), "{over}");
    }
    for missing in ["publicUrl", "shippedMessage"] {
        let mut letter = messaged(json!({ "shippedMessage": null }));
        letter.as_object_mut().unwrap().remove(missing);
        assert!(read(UNTRACKED, letter).is_none(), "{missing}");
    }
    let first = untracked(json!({ "publicUrl": null }));
    assert!(read(UNTRACKED, first).is_none());
    assert!(read(TRACKING, messaged(json!({}))).is_none());
}

#[test]
fn a_row_that_is_not_its_payload_is_refused() {
    for column in [
        "connection_id",
        "package_id",
        "record_id",
        "external_order_reference",
        "payload_digest",
    ] {
        let mut row = row(TRACKING, tracked(json!({})));
        row.insert(column.into(), "other".into());
        assert_eq!(WriteBack::read(&row), None, "{column}");
    }
}

/// The incumbent's own text of what is mirrored here.
#[test]
fn the_reports_are_the_incumbent_text() {
    let api = include_str!("../../tracking-writeback.ts");
    let codec = include_str!("../../../domain/tracking-writeback-codec.ts");
    let report = include_str!("../../report-tracking-writeback.ts");
    let runtime = include_str!("../../runtime.ts");
    let ended = include_str!("../../ended-connections.ts");
    let services = include_str!("../../../../../index.ts");
    let pins = [
        (
            api,
            "    payloadDigest(row.payload) !== row.payload_digest ||\n",
        ),
        (
            api,
            "    row.payload.connectionId !== row.connection_id ||\n    row.payload.packageId !== row.package_id ||\n    row.payload.recordId !== row.record_id ||\n    row.payload.externalOrderReference !== row.external_order_reference\n",
        ),
        (
            codec,
            "    ...(row.version === 2 ? [\"publicUrl\"] : []),\n",
        ),
        (
            codec,
            "  if (row.kind !== \"ship-without-tracking\" || row.providerKey !== \"tcgplayer\") invalid();\n  if (row.version === 2) assertShippedMessage(row);\n  else if (row.version !== 1 || row.shippedMessage !== null) invalid();\n",
        ),
        (
            codec,
            "  if (row.kind !== \"tracking-writeback\" || row.version !== 1 || row.providerKey !== \"tcgplayer\") invalid();\n",
        ),
        (
            codec,
            "    (row.publicUrl !== null && !publicTrackingUrl(row.publicUrl)) ||\n    (row.shippedMessage !== null &&\n",
        ),
        (
            codec,
            "        row.shippedMessage.length < 1 ||\n        row.shippedMessage.length > 512 ||\n        row.shippedMessage.includes(\"<\") ||\n        row.shippedMessage.includes(\">\") ||\n        row.publicUrl === null ||\n        !row.shippedMessage.includes(row.publicUrl)))\n",
        ),
        (
            codec,
            "  if (typeof value !== \"string\" || value.length < 1 || value.length > 512) invalid();\n",
        ),
        (
            report,
            "    streamId: `channels.tracking-writeback-${payload.operationId}`,\n    expectedVersion: \"no_stream\",\n",
        ),
        (
            report,
            "        performedByUserId: \"usr_channels_worker\",\n",
        ),
        (
            runtime,
            "              outcome: { kind: \"outcome-unknown\", reason: \"lease-expired\" },\n",
        ),
        (
            ended,
            "        { outcome: { kind: \"rejected\", reason: \"not-connected\" } },\n",
        ),
        (
            services,
            "            kind: operation.operationKind === \"tcgplayer-ship-without-tracking\" ? \"shipped-no-tracking\" : \"tracking\",\n",
        ),
    ];
    for (source, text) in pins {
        assert_eq!(source.matches(text).count(), 1, "{text}");
    }
}

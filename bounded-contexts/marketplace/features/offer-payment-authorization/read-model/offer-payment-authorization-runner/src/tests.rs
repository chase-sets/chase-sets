use super::*;
use serde_json::{Value, json};

const AT: &str = "2026-12-01T00:00:00.000Z";
const HASH: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "marketplace.offer-payment-authorization-acc_buyer".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn with(base: Value, extra: Value) -> Value {
    let mut base = base;
    for (k, v) in extra.as_object().unwrap() {
        base[k] = v.clone();
    }
    base
}

fn without(base: Value, key: &str) -> Value {
    let mut base = base;
    base.as_object_mut().unwrap().remove(key);
    base
}

fn card() -> Value {
    json!({ "useBalance": false, "instrumentId": "card_one", "category": "card" })
}

fn balance() -> Value {
    json!({ "useBalance": true, "instrumentId": null, "category": null })
}

fn snapshot() -> Value {
    json!({
        "state": "active",
        "generation": 1,
        "source": card(),
        "consentVersion": "offer-automatic-charge-v1",
        "latestHeldOrderId": null,
    })
}

fn record(snapshot: Value) -> Value {
    json!({ "buyerAccountId": "acc_buyer", "snapshot": snapshot })
}

fn preview() -> Value {
    json!({
        "previewId": HASH,
        "source": card(),
        "consentVersion": "offer-automatic-charge-v1",
        "authorityVersion": 3,
    })
}

fn planned(kind: &str, payload: Value) -> Values {
    match plan(&fact(kind, payload)) {
        Ok(Some(values)) => values,
        other => panic!("{other:?}"),
    }
}

fn accepted(payload: Value) -> bool {
    match plan(&fact(HELD, payload)) {
        Ok(Some(_)) => true,
        Err(Stop::Poison) => false,
        other => panic!("{other:?}"),
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

/// The projection name carries its context, so the lease names it twice.
#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:marketplace:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:marketplace.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Marketplace's worker graph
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
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["streamPrefixes"], json!(STREAM_PREFIXES));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let handlers = s["handlers"].as_object().unwrap();
    assert_eq!(handlers.len(), EVENT_TYPES.len());
    assert!(EVENT_TYPES.iter().all(|kind| handlers.contains_key(*kind)));
}

/// Marketplace declares a truncating group over the table at the default
/// revision, and builds its subscription from the manifest with the pinned
/// handlers.
#[test]
fn the_context_declares_the_reset_and_table() {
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
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    assert!(include_str!("../../../../../index.ts").contains(
        "[`marketplace.${authorizationProjectionName}`]: () => buildAuthorizationProjection(services.db),"
    ));
}

/// The handler runs its one statement, the incumbent's text, with its binds.
#[test]
fn the_statement_and_binds_are_the_incumbents() {
    let incumbent = include_str!("../../projection.ts");
    // The write, and the runtime's read of the row.
    assert_eq!(incumbent.matches(".query(").count(), 2);
    assert!(incumbent.contains(&format!("`{UPSERT_SQL}`")));
    for slice in [
        r##"  const handler: ProjectorHandlerMap[string] = async (event, context) => {
    const { buyerAccountId, snapshot } = authorizationRecordSchema.parse(event.data);
    const { source } = snapshot;
    // Every lifecycle fact and its standing fact append together, in that order.
    const version = event.streamVersion + (event.type === authorizationEvent.previewed ? 0 : 1);
"##,
        r##"      [
        buyerAccountId,
        snapshot.state,
        snapshot.generation,
        source?.useBalance ?? false,
        source?.instrumentId ?? null,
        source?.category ?? null,
        snapshot.consentVersion,
        snapshot.latestHeldOrderId,
        version,
      ],
    );
"##,
        r##"  return Object.fromEntries(
    Object.values(authorizationEvent)
      .filter((type) => type !== authorizationEvent.changed)
      .map((type) => [type, handler]),
  );
"##,
    ] {
        assert!(incumbent.contains(slice), "{slice}");
    }
}

/// Every lifecycle fact writes its snapshot at its standing fact's version, a
/// preview at its own.
#[test]
fn each_fact_writes_its_snapshot() {
    let on_card = |version: &str| {
        [
            s("acc_buyer"),
            s("active"),
            s("1"),
            s("false"),
            s("card_one"),
            s("card"),
            s("offer-automatic-charge-v1"),
            None,
            s(version),
        ]
    };
    for kind in EVENT_TYPES {
        let version = if kind == PREVIEWED { "4" } else { "5" };
        assert_eq!(
            planned(kind, record(snapshot())),
            on_card(version),
            "{kind}"
        );
    }
    // The operation and preview are checked and not written.
    let previewed = with(
        record(snapshot()),
        json!({ "operation": { "id": "op 1", "requestHash": HASH }, "preview": preview() }),
    );
    assert_eq!(planned(PREVIEWED, previewed), on_card("4"));
    let none = json!({
        "state": "none", "generation": 0, "source": null,
        "consentVersion": null, "latestHeldOrderId": null,
    });
    assert_eq!(
        planned(REQUIRED, record(none)),
        [
            s("acc_buyer"),
            s("none"),
            s("0"),
            s("false"),
            None,
            None,
            None,
            None,
            s("5")
        ]
    );
    let held = with(
        snapshot(),
        json!({ "state": "held", "generation": 2.0, "source": balance(), "latestHeldOrderId": "ord 1" }),
    );
    assert_eq!(
        planned(HELD, record(held)),
        [
            s("acc_buyer"),
            s("held"),
            s("2"),
            s("true"),
            None,
            None,
            s("offer-automatic-charge-v1"),
            s("ord 1"),
            s("5"),
        ]
    );
}

#[test]
fn other_rows_are_skipped_or_stall() {
    let changed = "marketplace.offer-payment-authorization.changed";
    assert_eq!(plan(&fact(changed, json!(7))), Ok(None));
    for kind in EVENT_TYPES {
        assert_eq!(plan(&fact(kind, json!([1]))), Err(Stop::Data), "{kind}");
        assert_eq!(plan(&fact(kind, json!("x"))), Err(Stop::Data), "{kind}");
    }
}

/// Every refusal of the record schema quarantines; the values beside each
/// bound apply.
#[test]
fn the_schema_decides_what_applies() {
    let card_face = "\u{1F0CF}";
    let digits = |n: usize| format!("offer-automatic-charge-v{}", "9".repeat(n));
    for ok in [
        json!({ "generation": 0 }),
        json!({ "generation": -0.0 }),
        json!({ "generation": 9007199254740991u64 }),
        json!({ "source": null }),
        json!({ "source": with(card(), json!({ "useBalance": true, "category": "bank-account" })) }),
        json!({ "consentVersion": digits(40) }),
        json!({ "latestHeldOrderId": card_face.repeat(128) }),
    ] {
        assert!(accepted(record(with(snapshot(), ok.clone()))), "{ok}");
    }
    for bad in [
        json!({ "state": "paused" }),
        json!({ "state": null }),
        json!({ "generation": -1 }),
        json!({ "generation": 1.5 }),
        json!({ "generation": "1" }),
        json!({ "generation": null }),
        json!({ "generation": 9007199254740992u64 }),
        json!({ "source": [] }),
        json!({ "source": "card" }),
        json!({ "source": with(balance(), json!({ "useBalance": false })) }),
        json!({ "source": with(balance(), json!({ "instrumentId": "card_one" })) }),
        json!({ "source": with(balance(), json!({ "category": "card" })) }),
        json!({ "source": without(balance(), "category") }),
        json!({ "source": without(balance(), "instrumentId") }),
        json!({ "source": with(card(), json!({ "category": "wallet" })) }),
        json!({ "source": with(card(), json!({ "instrumentId": "" })) }),
        json!({ "source": with(card(), json!({ "useBalance": "true" })) }),
        json!({ "source": with(card(), json!({ "displayLabel": "Card" })) }),
        json!({ "consentVersion": "offer-automatic-charge-v" }),
        json!({ "consentVersion": "offer-automatic-charge-v0" }),
        json!({ "consentVersion": "offer-automatic-charge-v01" }),
        json!({ "consentVersion": "offer-automatic-charge-v1\n" }),
        json!({ "consentVersion": " offer-automatic-charge-v1" }),
        json!({ "consentVersion": digits(41) }),
        json!({ "consentVersion": 1 }),
        json!({ "latestHeldOrderId": "" }),
        json!({ "latestHeldOrderId": 7 }),
        json!({ "latestHeldOrderId": card_face.repeat(129) }),
        json!({ "heldOrderIds": [] }),
    ] {
        assert!(!accepted(record(with(snapshot(), bad.clone()))), "{bad}");
    }
    for key in [
        "state",
        "generation",
        "source",
        "consentVersion",
        "latestHeldOrderId",
    ] {
        assert!(!accepted(record(without(snapshot(), key))), "{key}");
    }
    let operation = json!({ "id": "op 1", "requestHash": HASH });
    for ok in [
        json!({ "buyerAccountId": "x".repeat(128) }),
        json!({ "operation": operation }),
        json!({ "preview": preview() }),
        json!({ "preview": with(preview(), json!({ "source": balance(), "authorityVersion": 0 })) }),
    ] {
        assert!(accepted(with(record(snapshot()), ok.clone())), "{ok}");
    }
    for bad in [
        json!({ "buyerAccountId": "" }),
        json!({ "buyerAccountId": null }),
        json!({ "buyerAccountId": "x".repeat(129) }),
        json!({ "snapshot": null }),
        json!({ "snapshot": [] }),
        json!({ "operation": null }),
        json!({ "operation": with(operation.clone(), json!({ "id": "" })) }),
        json!({ "operation": with(operation.clone(), json!({ "requestHash": HASH.to_uppercase() })) }),
        json!({ "operation": with(operation.clone(), json!({ "requestHash": &HASH[1..] })) }),
        json!({ "operation": with(operation.clone(), json!({ "attemptId": "at_1" })) }),
        json!({ "operation": without(operation, "requestHash") }),
        json!({ "preview": null }),
        json!({ "preview": with(preview(), json!({ "source": null })) }),
        json!({ "preview": with(preview(), json!({ "consentVersion": null })) }),
        json!({ "preview": with(preview(), json!({ "authorityVersion": -1 })) }),
        json!({ "preview": with(preview(), json!({ "previewId": "short" })) }),
        json!({ "preview": with(preview(), json!({ "note": "x" })) }),
        json!({ "preview": without(preview(), "authorityVersion") }),
        json!({ "note": "x" }),
    ] {
        assert!(!accepted(with(record(snapshot()), bad.clone())), "{bad}");
    }
    for key in ["buyerAccountId", "snapshot"] {
        assert!(!accepted(without(record(snapshot()), key)), "{key}");
    }
}

/// The parse in `schema.rs` ports the incumbent's contracts as zod 4.6.7
/// reads them. A change to them, or to the locked zod, needs the port
/// revisited.
#[test]
fn the_parse_is_the_incumbent_schema() {
    let contracts = include_str!("../../../domain/contracts.ts");
    for slice in [
        r##"const identity = z.string().min(1).max(128);
const version = z.number().int().nonnegative().safe();
const consentVersion = z
  .string()
  .regex(/^offer-automatic-charge-v[1-9][0-9]*$/)
  .max(64);
export const instrumentCategorySchema = z.enum(["card", "bank-account"]);
export const paymentSourceSchema = z.strictObject({ useBalance: z.boolean(), instrumentId: identity.nullable() });
"##,
        r##"const validatedSourceSchema = z.discriminatedUnion("category", [
  z.strictObject({ useBalance: z.literal(true), instrumentId: z.null(), category: z.null() }),
  z.strictObject({ useBalance: z.boolean(), instrumentId: identity, category: instrumentCategorySchema }),
]);
"##,
        r##"export const authorizationSnapshotSchema = z.strictObject({
  state: z.enum(["none", "active", "payment-method-unavailable", "held", "revoked"]),
  generation: version,
  source: validatedSourceSchema.nullable(),
  consentVersion: consentVersion.nullable(),
  latestHeldOrderId: identity.nullable(),
});
"##,
        r##"const previewSchema = z.strictObject({ previewId: recoveryHashSchema, source: validatedSourceSchema, consentVersion });
"##,
        r##"export const authorizationRecordSchema = z.strictObject({
  buyerAccountId: identity,
  snapshot: authorizationSnapshotSchema,
  operation: z.strictObject({ id: identity, requestHash: recoveryHashSchema }).optional(),
  preview: previewSchema.extend({ authorityVersion: version }).optional(),
});

"##,
        r##"export const authorizationEvent = {
  previewed: "marketplace.offer-payment-authorization.previewed",
  authorized: "marketplace.offer-payment-authorization.authorized",
  resumed: "marketplace.offer-payment-authorization.resumed",
  revoked: "marketplace.offer-payment-authorization.revoked",
  held: "marketplace.offer-payment-authorization.held",
  unavailable: "marketplace.offer-payment-authorization.payment-method-unavailable",
  required: "marketplace.offer-payment-authorization.marked-required",
  changed: "marketplace.offer-payment-authorization.changed",
} as const;
"##,
    ] {
        assert!(contracts.contains(slice), "{slice}");
    }
    assert!(
        include_str!("../../../../mutation-recovery/domain/contracts.ts")
            .contains("export const recoveryHashSchema = z.string().regex(/^[a-f0-9]{64}$/);\n")
    );
    let lock = include_str!("../../../../../../../pnpm-lock.yaml");
    assert!(lock.contains("\n  zod@4.6.7:\n"));
    assert!(lock.contains("\n  zod@4.6.7: {}\n"));
    assert_eq!(lock.matches("\n  zod@").count(), 2);
}

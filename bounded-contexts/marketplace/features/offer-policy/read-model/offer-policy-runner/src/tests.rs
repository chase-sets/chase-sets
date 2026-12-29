use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const HASH: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "marketplace.offer-policy-bop_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn audit() -> Value {
    json!({
        "schemaVersion": 1,
        "policyId": "bop_1",
        "buyerAccountId": "acc_buyer",
        "actorUserId": "usr_buyer",
        "operationId": "op_1",
        "requestHash": HASH,
        "recordedAt": AT,
    })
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

fn selection() -> Value {
    json!({
        "offerId": "off_1",
        "offerVersion": 2,
        "catalogItemId": "cat_1",
        "productId": "cat_1::d1:o1",
        "selectedOptions": [{ "dimensionId": "d1", "optionId": "o1" }],
        "quantity": 1,
        "maximumUnitItemAmount": "12.50",
    })
}

fn terms() -> Value {
    json!({ "currency": "USD", "offers": [selection()] })
}

fn previewed(terms: Value) -> Value {
    with(
        audit(),
        json!({ "previewId": HASH, "policyVersion": 3, "terms": terms }),
    )
}

fn planned(kind: &str, payload: Value) -> Statement {
    match plan(&fact(kind, payload)) {
        Ok(Some(statement)) => statement,
        other => panic!("{other:?}"),
    }
}

fn patch(kind: &str, payload: Value) -> Value {
    let statement = planned(kind, payload);
    assert_eq!(statement.sql, PATCH_SQL);
    assert_eq!(statement.values[0].as_deref(), Some("bop_1"));
    assert_eq!(statement.values[2].as_deref(), Some("4"));
    serde_json::from_str(statement.values[1].as_deref().unwrap()).unwrap()
}

fn refused(kind: &str, payload: Value) -> bool {
    plan(&fact(kind, payload)) == Err(Stop::Poison)
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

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
    let mut handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    handlers.sort_unstable();
    assert_eq!(handlers, EVENT_TYPES);
}

/// Marketplace declares a truncating group over the two tables at revision
/// 2; its handler set is the policy runtime's own, built with the default
/// types, prefixes and batch sizes.
#[test]
fn the_context_declares_the_reset_and_tables() {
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
    assert_eq!(groups[0]["projectionRevision"], json!(REPLAY.revision));
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"    projectors: [
      createProjectionHandlerSet({
        projectionName: "marketplace-offer-policy-projection",
        handlers: buildBuyerOfferPolicyProjectionHandlers(deps.db),
      }),
    ],"#
    ));
}

/// Each handler runs its one statement, the incumbent's text, with its binds,
/// and the created state is the incumbent's initial state.
#[test]
fn the_statements_and_state_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    assert_eq!(incumbent.matches("db.query").count(), 3);
    for sql in [CREATED_SQL, PATCH_SQL, MEMBERSHIP_SQL] {
        assert!(incumbent.contains(&format!("`{sql}`")), "{sql}");
    }
    for binds in [
        "[\n          data.policyId,\n          data.buyerAccountId,\n          JSON.stringify({\n            ...initialBuyerOfferPolicyState,\n            policyId: data.policyId,\n            buyerAccountId: data.buyerAccountId,\n          }),\n          event.streamVersion,\n        ],",
        "[data.policyId, JSON.stringify(patch), event.streamVersion],",
        "[event.data.offerId, event.data.policyId, event.data.buyerAccountId],",
    ] {
        assert!(incumbent.contains(binds), "{binds}");
    }
    // Each fact's patch, as the handler builds it.
    assert!(incumbent.contains(
        r##"    let patch: Partial<BuyerOfferPolicyState>;
    switch (decoded.type) {
      case "marketplace.offer-policy.previewed":
        patch = {
          preview: {
            previewId: decoded.data.previewId,
            policyVersion: decoded.data.policyVersion,
            terms: decoded.data.terms,
          },
        };
        break;
      case "marketplace.offer-policy.authorized":
        patch = {
          status: "active",
          currency: decoded.data.terms.currency,
          authority: decoded.data.terms,
          revision: decoded.data.revision,
          preview: null,
        };
        break;
      case "marketplace.offer-policy.paused":
        patch = { status: "paused", preview: null };
        break;
      case "marketplace.offer-policy.stopped":
        patch = { status: "stopped", preview: null };
        break;
      case "marketplace.offer-policy.commitment-consumed":
        patch = {};
        break;
    }
"##
    ));
    let domain = include_str!("../../../domain/domain.ts");
    assert!(domain.contains(
        "export const initialBuyerOfferPolicyState: BuyerOfferPolicyState = {\n  policyId: null,\n  buyerAccountId: null,\n  status: \"draft\",\n  revision: 0,\n  currency: null,\n  authority: null,\n  preview: null,\n};"
    ));
    let created = planned(CREATED, audit());
    assert_eq!(created.sql, CREATED_SQL);
    assert_eq!(created.values[..2], [s("bop_1"), s("acc_buyer")]);
    assert_eq!(
        serde_json::from_str::<Value>(created.values[2].as_deref().unwrap()).unwrap(),
        json!({
            "policyId": "bop_1",
            "buyerAccountId": "acc_buyer",
            "status": "draft",
            "revision": 0,
            "currency": null,
            "authority": null,
            "preview": null,
        })
    );
    assert_eq!(created.values[3], s("4"));
}

/// The patches the handler merges, from the decoded payload.
#[test]
fn each_policy_fact_merges_its_patch() {
    let decoded = json!({ "currency": "USD", "adjustmentBps": 0, "offers": [selection()] });
    assert_eq!(
        patch(PREVIEWED, previewed(terms())),
        json!({ "preview": { "previewId": HASH, "policyVersion": 3, "terms": decoded } })
    );
    let authorized = with(
        previewed(terms()),
        json!({ "revision": 2, "consentedAt": "2026-12-02T00:00:00Z" }),
    );
    assert_eq!(
        patch(AUTHORIZED, authorized),
        json!({ "status": "active", "currency": "USD", "authority": decoded, "revision": 2, "preview": null })
    );
    assert_eq!(
        patch(PAUSED, audit()),
        json!({ "status": "paused", "preview": null })
    );
    assert_eq!(
        patch(STOPPED, audit()),
        json!({ "status": "stopped", "preview": null })
    );
    let consumed = with(
        audit(),
        json!({
            "offerId": "off_1",
            "offerVersion": 1,
            "revision": 1,
            "currency": "USD",
            "unitItemAmount": "anything",
            "quantity": 2,
            "itemAmount": "",
            "consumedItemAmount": "1",
            "evaluationEvidence": { "nested": [1, null, { "a": true }] },
        }),
    );
    assert_eq!(patch(COMMITMENT_CONSUMED, consumed), json!({}));
}

/// The transform drops the retired allowance, `.default(0)` fills only an
/// absent adjustment, and numbers come back as the integers JavaScript
/// writes.
#[test]
fn the_terms_are_parsed_as_zod_returns_them() {
    let spelled = json!({
        "currency": "EUR",
        "adjustmentBps": -2500.0,
        "itemCommitmentAllowance": "5.00",
        "offers": [with(selection(), json!({ "offerVersion": 2.0, "quantity": 1e1 }))],
    });
    let preview = patch(PREVIEWED, previewed(spelled));
    let terms = &preview["preview"]["terms"];
    assert_eq!(terms["adjustmentBps"].to_string(), "-2500");
    assert!(terms.get("itemCommitmentAllowance").is_none());
    assert_eq!(terms["offers"][0]["offerVersion"].to_string(), "2");
    assert_eq!(terms["offers"][0]["quantity"].to_string(), "10");
    let zero = patch(
        PREVIEWED,
        previewed(json!({ "currency": "USD", "adjustmentBps": -0.0, "offers": [selection()] })),
    );
    assert_eq!(zero["preview"]["terms"]["adjustmentBps"].to_string(), "0");
    // An outcome list is checked and handed on, and not written.
    let outcomes = json!([
        { "offerId": "off_1", "currentUnitItemAmount": "10.00", "result": { "status": "target", "unitItemAmount": "9.00", "evidence": {} } },
        { "offerId": "off_2", "currentUnitItemAmount": "0.00", "result": { "status": "held", "reason": "", "evidence": { "x": 1 } } },
    ]);
    let told = with(previewed(terms_value()), json!({ "outcomes": outcomes }));
    let decoded = schema::decode(PREVIEWED, told.as_object().unwrap()).unwrap();
    assert_eq!(decoded.preview.unwrap().outcomes, Some(outcomes));
    let preview = patch(PREVIEWED, told);
    assert!(preview["preview"].get("outcomes").is_none());
    let without = previewed(terms_value());
    let decoded = schema::decode(PREVIEWED, without.as_object().unwrap()).unwrap();
    assert_eq!(decoded.preview.unwrap().outcomes, None);
}

fn terms_value() -> Value {
    terms()
}

/// zod 4.6 counts a string's length in code points: 1024 cards of two UTF-16
/// units each are a product id, 1025 are not.
#[test]
fn a_length_counts_code_points() {
    let card = "\u{1F0CF}";
    let offers = |n: usize| json!([with(selection(), json!({ "productId": card.repeat(n) }))]);
    assert!(
        plan(&fact(
            PREVIEWED,
            previewed(json!({ "currency": "USD", "offers": offers(1024) }))
        ))
        .is_ok()
    );
    assert!(refused(
        PREVIEWED,
        previewed(json!({ "currency": "USD", "offers": offers(1025) }))
    ));
}

/// Every refusal of the codec quarantines; none writes.
#[test]
fn the_codec_refusals_quarantine() {
    let bad_audits = [
        with(audit(), json!({ "schemaVersion": 2 })),
        with(audit(), json!({ "schemaVersion": "1" })),
        with(audit(), json!({ "policyId": "" })),
        with(audit(), json!({ "policyId": "bop 1" })),
        with(audit(), json!({ "policyId": "x".repeat(129) })),
        with(audit(), json!({ "buyerAccountId": 7 })),
        with(audit(), json!({ "actorUserId": null })),
        with(audit(), json!({ "requestHash": HASH.to_uppercase() })),
        with(audit(), json!({ "requestHash": &HASH[1..] })),
        with(
            audit(),
            json!({ "recordedAt": "2026-12-01T00:00:00.000+00:00" }),
        ),
        with(audit(), json!({ "recordedAt": "2026-12-01T00:00Z" })),
        with(audit(), json!({ "extra": true })),
        without(audit(), "operationId"),
    ];
    for payload in bad_audits {
        for kind in [CREATED, PAUSED, STOPPED] {
            assert!(refused(kind, payload.clone()), "{kind} {payload}");
        }
    }
    // A paused fact carries no preview members.
    assert!(refused(PAUSED, previewed(terms())));
    let bad_terms = [
        json!({ "currency": "usd", "offers": [selection()] }),
        json!({ "currency": "USD", "offers": [] }),
        json!({ "currency": "USD", "offers": vec![selection(); 101] }),
        json!({ "currency": "USD", "adjustmentBps": 1, "offers": [selection()] }),
        json!({ "currency": "USD", "adjustmentBps": -2501, "offers": [selection()] }),
        json!({ "currency": "USD", "adjustmentBps": -1.5, "offers": [selection()] }),
        json!({ "currency": "USD", "adjustmentBps": null, "offers": [selection()] }),
        json!({ "currency": "USD", "itemCommitmentAllowance": 5, "offers": [selection()] }),
        json!({ "currency": "USD", "offers": [selection()], "other": 1 }),
        json!({ "currency": "USD", "offers": [with(selection(), json!({ "offerVersion": 0 }))] }),
        json!({ "currency": "USD", "offers": [with(selection(), json!({ "quantity": 9007199254740992u64 }))] }),
        json!({ "currency": "USD", "offers": [with(selection(), json!({ "productId": "" }))] }),
        json!({ "currency": "USD", "offers": [with(selection(), json!({ "productId": "\u{1F0CF}".repeat(1025) }))] }),
        json!({ "currency": "USD", "offers": [with(selection(), json!({ "maximumUnitItemAmount": "0.00" }))] }),
        json!({ "currency": "USD", "offers": [with(selection(), json!({ "maximumUnitItemAmount": "012.50" }))] }),
        json!({ "currency": "USD", "offers": [with(selection(), json!({ "maximumUnitItemAmount": "12.5" }))] }),
        json!({ "currency": "USD", "offers": [with(selection(), json!({ "maximumUnitItemAmount": "99999999999.00" }))] }),
        json!({ "currency": "USD", "offers": [with(selection(), json!({ "selectedOptions": [{ "dimensionId": "d1" }] }))] }),
        json!({ "currency": "USD", "offers": [with(selection(), json!({ "selectedOptions": vec![json!({ "dimensionId": "d", "optionId": "o" }); 101] }))] }),
        json!({ "currency": "USD", "offers": [with(selection(), json!({ "extra": 1 }))] }),
        json!({ "currency": "USD", "offers": [without(selection(), "quantity")] }),
    ];
    for terms in bad_terms {
        assert!(refused(PREVIEWED, previewed(terms.clone())), "{terms}");
    }
    let bad_previews = [
        with(previewed(terms()), json!({ "previewId": "abc" })),
        with(previewed(terms()), json!({ "policyVersion": 0 })),
        with(previewed(terms()), json!({ "outcomes": null })),
        with(
            previewed(terms()),
            json!({ "outcomes": [{ "offerId": "off_1", "currentUnitItemAmount": "1.00", "result": { "status": "other", "evidence": {} } }] }),
        ),
        with(
            previewed(terms()),
            json!({ "outcomes": [{ "offerId": "off_1", "currentUnitItemAmount": "1.00", "result": { "status": "held", "reason": "r", "evidence": [] } }] }),
        ),
        with(
            previewed(terms()),
            json!({ "outcomes": [{ "offerId": "off_1", "currentUnitItemAmount": "1.00", "result": { "status": "target", "unitItemAmount": "1.00", "reason": "r", "evidence": {} } }] }),
        ),
        with(previewed(terms()), json!({ "revision": 1 })),
        without(previewed(terms()), "terms"),
    ];
    for payload in bad_previews {
        assert!(refused(PREVIEWED, payload.clone()), "{payload}");
    }
    let authorized = with(
        previewed(terms()),
        json!({ "revision": 1, "consentedAt": AT }),
    );
    assert!(plan(&fact(AUTHORIZED, authorized.clone())).is_ok());
    assert!(refused(
        AUTHORIZED,
        without(authorized.clone(), "consentedAt")
    ));
    assert!(refused(
        AUTHORIZED,
        with(authorized.clone(), json!({ "revision": 0 }))
    ));
    assert!(refused(
        AUTHORIZED,
        with(authorized, json!({ "consentedAt": "yesterday" }))
    ));
    let consumed = with(
        audit(),
        json!({
            "offerId": "off_1", "offerVersion": 1, "revision": 1, "currency": "USD",
            "unitItemAmount": "1.00", "quantity": 1, "itemAmount": "1.00",
            "consumedItemAmount": "1.00", "evaluationEvidence": {},
        }),
    );
    assert!(plan(&fact(COMMITMENT_CONSUMED, consumed.clone())).is_ok());
    // Its offerId is any non-empty string, not an identity.
    for offer_id in ["off.1 with spaces/and a tail".to_owned(), "x".repeat(200)] {
        let payload = with(consumed.clone(), json!({ "offerId": offer_id }));
        assert!(
            plan(&fact(COMMITMENT_CONSUMED, payload)).is_ok(),
            "{offer_id}"
        );
    }
    assert!(refused(
        COMMITMENT_CONSUMED,
        with(consumed.clone(), json!({ "offerId": "" }))
    ));
    // Its amounts are any strings.
    let plain = json!({ "unitItemAmount": "", "itemAmount": "plain", "consumedItemAmount": "1" });
    assert!(plan(&fact(COMMITMENT_CONSUMED, with(consumed.clone(), plain))).is_ok());
    for bad in [
        json!({ "evaluationEvidence": [] }),
        json!({ "evaluationEvidence": null }),
        json!({ "quantity": 0 }),
        json!({ "currency": "US" }),
        json!({ "itemAmount": 1 }),
    ] {
        assert!(
            refused(COMMITMENT_CONSUMED, with(consumed.clone(), bad.clone())),
            "{bad}"
        );
    }
}

/// zod 4's date accepts the 29th of February only in a leap year and every
/// month's own last day; the time needs seconds and a `Z`.
#[test]
fn the_datetime_is_zods() {
    for ok in [
        "2024-02-29T00:00:00Z",
        "2000-02-29T23:59:59.1Z",
        "0000-02-29T12:00:00Z",
        "2400-02-29T12:00:00Z",
        "1904-02-29T12:00:00.123456789Z",
        "2026-01-31T00:00:00Z",
        "2026-04-30T00:00:00Z",
        "2026-12-01T00:00:00.000Z",
    ] {
        assert!(schema::datetime(ok), "{ok}");
    }
    for bad in [
        "2026-02-29T00:00:00Z",
        "1900-02-29T00:00:00Z",
        "2100-02-29T00:00:00Z",
        "2026-04-31T00:00:00Z",
        "2026-02-30T00:00:00Z",
        "2026-13-01T00:00:00Z",
        "2026-00-01T00:00:00Z",
        "2026-01-00T00:00:00Z",
        "2026-01-01T24:00:00Z",
        "2026-01-01T00:60:00Z",
        "2026-01-01T00:00:60Z",
        "2026-01-01T00:00:00.Z",
        "2026-01-01T00:00:00",
        "2026-01-01 00:00:00Z",
        "2026-01-01T00:00:00z",
        "2026-01-01T00:00:00+00:00",
        "+12026-01-01T00:00:00Z",
        "2026-01-01T00:00:00Z\n",
        "２026-01-01T00:00:00Z",
    ] {
        assert!(!schema::datetime(bad), "{bad}");
    }
}

/// The membership fact is read without the codec; node-postgres binds its
/// members as they are.
#[test]
fn the_membership_binds_its_members() {
    let bound = planned(
        POLICY_BOUND,
        json!({ "offerId": "off_1", "policyId": "bop_1", "buyerAccountId": "acc_buyer", "extra": [1] }),
    );
    assert_eq!(bound.sql, MEMBERSHIP_SQL);
    assert_eq!(bound.values, vec![s("off_1"), s("bop_1"), s("acc_buyer")]);
    let scalars = planned(
        POLICY_BOUND,
        json!({ "offerId": 1.5, "policyId": true, "buyerAccountId": null }),
    );
    assert_eq!(scalars.values, vec![s("1.5"), s("true"), None]);
    assert_eq!(
        plan(&fact(POLICY_BOUND, json!({ "offerId": ["off_1"] }))),
        Err(Stop::ArrayBind("offerId"))
    );
    assert_eq!(
        plan(&fact(
            POLICY_BOUND,
            json!({ "offerId": "off_1", "policyId": {} })
        )),
        Err(Stop::ObjectBind("policyId"))
    );
}

#[test]
fn other_rows_are_skipped_or_stall() {
    assert_eq!(plan(&fact("marketplace.offer.created", json!(7))), Ok(None));
    for kind in EVENT_TYPES {
        assert_eq!(plan(&fact(kind, json!([1]))), Err(Stop::Data), "{kind}");
        assert_eq!(plan(&fact(kind, json!("x"))), Err(Stop::Data), "{kind}");
    }
}

/// The decode in `schema.rs` ports the incumbent's codec and contracts as
/// zod 4.6.7 reads them, with the canonical money check. A change to any of
/// them, or to the locked zod, needs the port revisited.
#[test]
fn the_decode_is_the_incumbent_codec() {
    let pinned: [(&str, &[&str]); 3] = [
        (
            include_str!("../../../domain/codec.ts"),
            &[
                r##"const preview = buyerOfferPolicyAuditSchema.extend({
  previewId: z.string().regex(/^[a-f0-9]{64}$/),
  policyVersion: z.number().int().positive().safe(),
  terms: buyerOfferPolicyTermsSchema
    .extend({ itemCommitmentAllowance: z.string().optional() })
    .transform(({ itemCommitmentAllowance: _retired, ...terms }) => terms),
  outcomes: z.array(buyerOfferPolicyOutcomeSchema).max(100).optional(),
});
const eventSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("marketplace.offer-policy.created"), data: buyerOfferPolicyAuditSchema }),
  z.strictObject({ type: z.literal("marketplace.offer-policy.previewed"), data: preview }),
  z.strictObject({
    type: z.literal("marketplace.offer-policy.authorized"),
    data: preview.extend({ revision: z.number().int().positive().safe(), consentedAt: z.iso.datetime() }),
  }),
  z.strictObject({ type: z.literal("marketplace.offer-policy.paused"), data: buyerOfferPolicyAuditSchema }),
  z.strictObject({ type: z.literal("marketplace.offer-policy.stopped"), data: buyerOfferPolicyAuditSchema }),
  // Decode-only historical event; new commands never encode this retired payload.
  z.strictObject({
    type: z.literal("marketplace.offer-policy.commitment-consumed"),
    data: buyerOfferPolicyAuditSchema.extend({
      offerId: z.string().min(1),
      offerVersion: z.number().int().positive().safe(),
      revision: z.number().int().positive().safe(),
      currency: z.string().regex(/^[A-Z]{3}$/),
      unitItemAmount: z.string(),
      quantity: z.number().int().positive().safe(),
      itemAmount: z.string(),
      consumedItemAmount: z.string(),
      evaluationEvidence: z.record(z.string(), z.json()),
    }),
  }),
]);
"##,
                r##"  decode(event) {
    return eventSchema.parse({ type: event.eventType, data: event.payload });
  },
"##,
            ],
        ),
        (
            include_str!("../../../domain/contracts.ts"),
            &[
                r##"const identity = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/);
const amount = z
  .string()
  .max(13)
  .refine((value): boolean => isCanonicalMoneyAmount(value), "A canonical item amount is required.");
const version = z.number().int().nonnegative().safe();
export const buyerOfferPolicySelectionSchema = z.strictObject({
  offerId: identity,
  offerVersion: version.positive(),
  catalogItemId: identity,
  productId: z.string().min(1).max(1024),
  selectedOptions: z.array(z.strictObject({ dimensionId: identity, optionId: identity })).max(100),
  quantity: z.number().int().positive().safe(),
  maximumUnitItemAmount: amount.refine((value) => value !== "0.00"),
});
export const buyerOfferPolicyTermsSchema = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/),
  adjustmentBps: z.number().int().min(-2500).max(0).default(0),
  offers: z.array(buyerOfferPolicySelectionSchema).min(1).max(100),
});
export type BuyerOfferPolicyTerms = z.output<typeof buyerOfferPolicyTermsSchema>;
export type BuyerOfferPolicySelection"##,
                r##"export const buyerOfferPolicyOutcomeSchema = z.strictObject({
  offerId: identity,
  currentUnitItemAmount: amount,
  result: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("target"), unitItemAmount: amount, evidence: z.record(z.string(), z.json()) }),
    z.strictObject({ status: z.literal("held"), reason: z.string(), evidence: z.record(z.string(), z.json()) }),
  ]),
});
"##,
                r##"export const buyerOfferPolicyAuditSchema = z.strictObject({
  schemaVersion: z.literal(1),
  policyId: identity,
  buyerAccountId: identity,
  actorUserId: identity,
  operationId: identity,
  requestHash: z.string().regex(/^[a-f0-9]{64}$/),
  recordedAt: z.iso.datetime(),
});
"##,
            ],
        ),
        (
            include_str!("../../../../../../../contracts/primitives/money.ts"),
            &[
                r##"export const MONEY_AMOUNT_MAX_CENTS = 999_999_999_999n;
"##,
                r##"const MONEY_DECIMAL_PATTERN = /^\d+(?:\.\d{1,2})?$/;
"##,
                r##"function parseMoneyCents(value: string, options: ParseMoneyOptions = {}): bigint | null {
  const text = value.trim();
  const pattern = options.allowNegative ? SIGNED_MONEY_DECIMAL_PATTERN : MONEY_DECIMAL_PATTERN;
  if (!pattern.test(text)) {
    return null;
  }

  const negative = text.startsWith("-");
  const unsigned = negative ? text.slice(1) : text;
  const [wholePart = "0", fractionalPart = ""] = unsigned.split(".");
  const wholeCents = BigInt(wholePart) * 100n;
  const fractionalCents = BigInt(fractionalPart.padEnd(2, "0"));
  const cents = wholeCents + fractionalCents;
  if (cents > (options.maxCents ?? MONEY_AMOUNT_MAX_CENTS)) {
    return null;
  }

  if (negative && cents > 0n) {
    return -cents;
  }
  return cents;
}
"##,
                r##"export function tryMoneyToCents(value: string): bigint | null {
  return parseMoneyCents(value);
}
"##,
                r##"export function moneyToCents(value: string): bigint {
  const cents = tryMoneyToCents(value);
  if (cents === null) {
    throw new Error(`Money amount must be a non-negative decimal at or below ${MONEY_AMOUNT_MAX}.`);
  }
  return cents;
}
"##,
                r##"export function isCanonicalMoneyAmount(value: string): value is MoneyAmount {
  return /^\d+\.\d{2}$/.test(value) && tryMoneyToCents(value) !== null && formatCents(moneyToCents(value)) === value;
}
"##,
                r##"function formatCents(cents: bigint): string {
  const sign = cents < 0n ? "-" : "";
  const absolute = cents < 0n ? -cents : cents;
  return `${sign}${absolute / 100n}.${(absolute % 100n).toString().padStart(2, "0")}`;
}
"##,
            ],
        ),
    ];
    for (text, slices) in pinned {
        for slice in slices {
            assert!(text.contains(slice), "{slice}");
        }
    }
    let lock = include_str!("../../../../../../../pnpm-lock.yaml");
    assert!(lock.contains("\n  zod@4.6.7:\n"));
    assert!(lock.contains("\n  zod@4.6.7: {}\n"));
    assert_eq!(lock.matches("\n  zod@").count(), 2);
}

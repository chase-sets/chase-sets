use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "pricing.recommendation-rec-1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn planned(kind: &str, payload: Value) -> Statement {
    plan(&fact(kind, payload)).unwrap().unwrap()
}

fn s(text: &str) -> Option<String> {
    Some(text.into())
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:pricing:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:pricing.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Pricing's worker graph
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

/// Pricing declares no group for this projection, so the runtime's implicit
/// group (revision 1, no owned table) resets by replay alone.
#[test]
fn the_context_declares_no_group() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    assert!(
        !context["projectionGroups"]
            .as_array()
            .unwrap()
            .iter()
            .any(|g| g["projectionName"] == json!(PROJECTION))
    );
    assert_eq!(REPLAY.revision, 1);
    let groups = include_str!(
        "../../../../../../../infrastructure/bounded-context-runtime/projection-groups.ts"
    );
    assert!(groups.contains(
        r#"    .map((projection) => ({
      projectionName: projection.projectionName,
      projectionRevision: 1,
      sourceContextNames: [entry.contextName],
      ownedTables: [],
      requiredDuringBootstrap: false,
    }));"#
    ));
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "pricing-recommendation-projection",
        handlers: buildPricingRecommendationProjectionHandlers(deps.db),
      }),"#
    ));
}

/// Every statement with its binds is the incumbent text this crate ports, in
/// its order, so a change to any of them fails until the port is revisited.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    let pinned = [
        (
            RECORDED_SQL,
            r#"        [
          data.recommendationId,
          data.catalogItemId,
          data.sellerAccountId,
          data.marketPriceAmount,
          data.marketCurrency,
          data.observedAt,
        ],"#,
        ),
        (
            PUBLISHED_SQL,
            r#"        [data.recommendationId, data.recommendedListAmount, data.reason, data.publishedAt],"#,
        ),
        (
            PROPOSED_SQL,
            r#"        [
          data.recommendationId,
          data.catalogItemId,
          data.sellerAccountId,
          data.actionType,
          data.listingId,
          data.inventoryItemId,
          data.marketPriceAmount,
          data.marketCurrency,
          data.marketSignalType,
          data.observedAt,
          data.currentPriceAmount,
          data.recommendedListAmount,
          data.reason,
          data.quantityCap,
        ],"#,
        ),
        (
            APPLIED_SQL,
            r#"        [data.recommendationId, data.appliedListingId, data.appliedAt],"#,
        ),
        (
            FAILED_SQL,
            r#"        [data.recommendationId, data.errorMessage, data.failedAt],"#,
        ),
        (
            DISMISSED_SQL,
            r#"        [data.recommendationId, data.dismissedAt],"#,
        ),
    ];
    let mut from = 0;
    for (sql, binds) in pinned {
        let text = format!("`{sql}`,\n{binds}\n");
        let at = incumbent[from..]
            .find(&text)
            .unwrap_or_else(|| panic!("{text}"));
        from += at + text.len();
    }
    assert_eq!(incumbent.matches(".query(").count(), 6);
    // Every handled type names its handler once; the pinned statements above
    // are in this order.
    let handlers: Vec<usize> = [
        "pricing.market-price-snapshot.recorded",
        "pricing.recommendation.published",
        "pricing.recommendation.proposed",
        "pricing.recommendation.applied",
        "pricing.recommendation.failed",
        "pricing.recommendation.dismissed",
    ]
    .iter()
    .map(|kind| {
        incumbent
            .find(&format!("\"{kind}\": async (event) => {{"))
            .unwrap_or_else(|| panic!("{kind}"))
    })
    .collect();
    assert!(handlers.is_sorted());
    assert_eq!(incumbent.matches("async (event) => {").count(), 6);
}

/// Each fact binds its own members in the incumbent's order; every value here
/// names its member.
#[test]
fn each_fact_binds_its_members() {
    for (kind, sql, members) in [
        (
            "pricing.market-price-snapshot.recorded",
            RECORDED_SQL,
            vec![
                "recommendationId",
                "catalogItemId",
                "sellerAccountId",
                "marketPriceAmount",
                "marketCurrency",
                "observedAt",
            ],
        ),
        (
            "pricing.recommendation.published",
            PUBLISHED_SQL,
            vec![
                "recommendationId",
                "recommendedListAmount",
                "reason",
                "publishedAt",
            ],
        ),
        (
            "pricing.recommendation.proposed",
            PROPOSED_SQL,
            vec![
                "recommendationId",
                "catalogItemId",
                "sellerAccountId",
                "actionType",
                "listingId",
                "inventoryItemId",
                "marketPriceAmount",
                "marketCurrency",
                "marketSignalType",
                "observedAt",
                "currentPriceAmount",
                "recommendedListAmount",
                "reason",
                "quantityCap",
            ],
        ),
        (
            "pricing.recommendation.applied",
            APPLIED_SQL,
            vec!["recommendationId", "appliedListingId", "appliedAt"],
        ),
        (
            "pricing.recommendation.failed",
            FAILED_SQL,
            vec!["recommendationId", "errorMessage", "failedAt"],
        ),
        (
            "pricing.recommendation.dismissed",
            DISMISSED_SQL,
            vec!["recommendationId", "dismissedAt"],
        ),
    ] {
        let data: Map<String, Value> = members
            .iter()
            .map(|m| ((*m).to_owned(), json!(m)))
            .collect();
        assert_eq!(
            planned(kind, Value::Object(data)),
            Statement {
                sql,
                values: members.iter().map(|m| s(m)).collect(),
            },
            "{kind}"
        );
    }
}

/// Numbers and booleans bind through `String`, null and missing as NULL.
#[test]
fn a_member_binds_as_node_postgres_text() {
    let values = planned(
        "pricing.recommendation.proposed",
        json!({
            "recommendationId": "rec_1",
            "listingId": null,
            "marketPriceAmount": 12.5,
            "currentPriceAmount": 1e21,
            "reason": true,
            "quantityCap": 3,
        }),
    )
    .values;
    assert_eq!(values[0], s("rec_1"));
    assert_eq!(values[1], None);
    assert_eq!(values[4], None);
    assert_eq!(values[6], s("12.5"));
    assert_eq!(values[10], s("1e+21"));
    assert_eq!(values[12], s("true"));
    assert_eq!(values[13], s("3"));
}

/// Every statement has as many placeholders as binds.
#[test]
fn the_binds_fill_the_placeholders() {
    for kind in EVENT_TYPES {
        let statement = planned(kind, json!({}));
        let highest = (1..=99)
            .rev()
            .find(|n| statement.sql.contains(&format!("${n}")))
            .unwrap();
        assert_eq!(statement.values.len(), highest, "{kind}");
    }
}

#[test]
fn other_types_are_passed_over() {
    for kind in ["pricing.recommendation.viewed", "pricing.unhandled"] {
        assert_eq!(plan(&fact(kind, json!(3))), Ok(None));
    }
}

/// A payload that is not an object, and array or object binds, stall.
#[test]
fn unported_shapes_stop() {
    for payload in [json!(null), json!([1]), json!("x"), json!(1)] {
        for kind in EVENT_TYPES {
            assert_eq!(plan(&fact(kind, payload.clone())), Err(Stop::Data));
        }
    }
    for kind in EVENT_TYPES {
        for value in [json!(["rec_1"]), json!({"a": 1})] {
            assert_eq!(
                plan(&fact(kind, json!({"recommendationId": value}))),
                Err(Stop::Coercion("recommendationId")),
                "{kind}"
            );
        }
    }
}

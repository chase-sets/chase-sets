//! The state group's plan against `state-projection.ts` and the connection
//! handlers of `facts-projection.ts`.
use crate::state::*;
use crate::tests::{AT, FACTS, fact_on, s, values};
use crate::{Group, STATE_EVENT_TYPES, Statement, Stop, plan};
use serde_json::{Value, json};

const STATE: &str = include_str!("../../state-projection.ts");

/// `state-projection.ts` around its statements, in its order.
const TEXT: [&str; 17] = [
    r#"import type { ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

export function buildChannelListingStateProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  return {
    "channels.channel-publication-configuration.settings-replaced": async (event) => {
      const data = record(event.data);
      const settings = record(data.settings);
      await db.query(
        "#,
    r#",
        [
          data.connectionId,
          settings.titlePrefix,
          settings.titleSuffix,
          settings.descriptionFooter,
          JSON.stringify(settings.categoryAllowlist),
          JSON.stringify(settings.excludedListingIds),
          settings.publishQuantityCap ?? null,
          settings.lowStockWithholdUnits ?? null,
          settings.priceIncreasePercent ?? null,
          event.timing.recordedAt,
          event.streamVersion,
          settings.minimumPriceAmountMinor ?? null,
          settings.unmatchedCondition ?? null,
        ],
      );
    },
    "channels.channel-publication-configuration.shipped-message-replaced": async (event) => {
      const data = record(event.data);
      const settings = record(data.shippedMessage);
      await db.query(
        "#,
    r#",
        [data.connectionId, settings.enabled, settings.template, event.timing.recordedAt, event.streamVersion],
      );
    },
    "channels.channel-publication-configuration.mapping-candidate-recorded": async (event) => {
      const data = record(event.data);
      for (const candidateValue of array(data.candidates)) {
        const candidate = record(candidateValue);
        await db.query(
          "#,
    r#",
          [
            data.connectionId,
            candidate.dimension,
            candidate.sourceKey,
            candidate.proposedTargetKey,
            candidate.confidenceTier,
            data.provenance,
            JSON.stringify(candidate.evidence),
            event.timing.recordedAt,
            event.streamVersion,
          ],
        );
      }
    },
    "channels.channel-publication-configuration.mapping-review-decided": async (event) => {
      const data = record(event.data);
      await db.query(
        "#,
    r#",
        [
          data.connectionId,
          data.dimension,
          data.sourceKey,
          data.targetKey,
          data.confidenceTier,
          data.reviewStatus,
          JSON.stringify(data.evidence),
          event.timing.recordedAt,
          event.streamVersion,
        ],
      );
    },
    "channels.channel-listing.desired-state-changed": async (event) => {
      const data = record(event.data);
      if (data.desiredStateSequence !== event.streamVersion) {
        throw new Error("Channel Listing Desired State sequence must equal the committed Link stream version.");
      }
      await db.query(
        "#,
    r#",
        [
          data.connectionId,
          data.listingId,
          data.channelListingId,
          data.desiredStateSequence,
          data.listingRevision,
          data.desiredStateHash,
          data.intent,
          JSON.stringify(data),
          event.timing.recordedAt,
          event.streamVersion,
        ],
      );
    },
    "channels.channel-listing.existing-ended": async (event) => {
      const data = record(event.data);
      await db.query(
        "#,
    r#",
        [data.connectionId, data.listingId, event.timing.recordedAt, event.streamVersion],
      );
    },
    "channels.channel-listing.existing-managed": async (event) => {
      const data = record(event.data);
      await db.query(
        "#,
    r#",
        [
          data.connectionId,
          data.listingId,
          data.channelListingId,
          data.externalListingId,
          data.externalOfferId,
          event.timing.recordedAt,
          event.streamVersion,
        ],
      );
    },
    "channels.channel-listing.publication-blocked": async (event) => {
      const data = record(event.data);
      await db.query(
        "#,
    r#",
        [
          data.connectionId,
          data.listingId,
          data.channelListingId,
          JSON.stringify(data.reasons),
          event.timing.recordedAt,
          event.streamVersion,
        ],
      );
    },
    "channels.channel-listing.publication-recorded": async (event) => {
      const data = record(event.data);
      const outcome = record(data.outcome);
      const binding = JSON.stringify({
        channelListingId: data.channelListingId,
        sequence: data.reportedDesiredStateSequence,
        listingRevision: data.reportedListingRevision,
        desiredStateHash: data.reportedDesiredStateHash,
      });
      await db.query(
        "#,
    r#",
        [
          data.operationId,
          data.channelListingId,
          data.reportedDesiredStateSequence,
          data.reportedListingRevision,
          data.reportedDesiredStateHash,
          event.timing.recordedAt,
        ],
      );
      const operation = await db.query<{ operation_id: string }>(
        "#,
    r#",
        [
          data.operationId,
          data.channelListingId,
          data.reportedDesiredStateSequence,
          data.reportedListingRevision,
          data.reportedDesiredStateHash,
        ],
      );
      if (operation.rows.length !== 1) {
        throw new Error("Channel publication operation was rebound across Listing Links.");
      }
      if (outcome.kind === "succeeded" && data.adoption === "identity-adopted") {
        await db.query(
          "#,
    r#",
          [
            data.channelListingId,
            data.operationId,
            outcome.externalListingId,
            outcome.externalOfferId ?? null,
            outcome.providerRevision ?? null,
            binding,
            event.timing.recordedAt,
            event.streamVersion,
          ],
        );
        return;
      }
      if (outcome.kind === "succeeded") {
        await db.query(
          "#,
    r#",
          [
            data.channelListingId,
            data.operationId,
            outcome.externalListingId,
            outcome.externalOfferId ?? null,
            outcome.providerRevision ?? null,
            binding,
            event.timing.recordedAt,
            event.streamVersion,
          ],
        );
        return;
      }
      await db.query(
        "#,
    r#",
        [
          data.channelListingId,
          data.operationId,
          outcome.kind === "rejected" ? outcome.code : "outcome-unknown",
          binding,
          event.timing.recordedAt,
          event.streamVersion,
        ],
      );
    },
    "channels.channel-listing-reconciliation.run-enqueued": async (event) => {
      const data = record(event.data);
      await db.query(
        "#,
    r#",
        [data.runId, data.connectionId, data.scope, data.scopeKey, event.timing.recordedAt, event.streamVersion],
      );
    },
    "channels.channel-listing-reconciliation.chunk-drained": async (event) => {
      const data = record(event.data);
      await db.query(
        "#,
    r#",
        [data.runId, data.toCursor, data.processedCount, data.remaining, event.timing.recordedAt, event.streamVersion],
      );
    },
    "channels.channel-listing-reconciliation.run-settled": async (event) => {
      const data = record(event.data);
      const outcome = record(data.outcome);
      await db.query(
        "#,
    r#",
        [
          data.runId,
          outcome.kind,
          outcome.kind === "failed" ? outcome.code : null,
          outcome.kind === "complete" ? outcome.processedCount : 0,
          event.timing.recordedAt,
          event.streamVersion,
        ],
      );
    },
  };
}

function record(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}
function array(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}
"#,
];

fn planned(kind: &str, payload: Value) -> Result<Vec<Statement>, Stop> {
    let kind = format!("channels.{kind}");
    assert!(STATE_EVENT_TYPES.contains(&kind.as_str()), "{kind}");
    plan(Group::State, &fact_on("channels.any", &kind, payload))
}

/// The one statement planned, without the recorded time and version it binds last.
fn one(kind: &str, payload: Value) -> (&'static str, Vec<Option<String>>) {
    values(
        Group::State,
        "channels.any",
        &format!("channels.{kind}"),
        payload,
    )
}

/// The whole incumbent file is these statements and this text, so any change to
/// a handler, a binding or a helper fails here.
#[test]
fn the_state_handlers_are_the_incumbent_text() {
    let statements = [
        SETTINGS_SQL,
        SHIPPED_MESSAGE_SQL,
        CANDIDATE_SQL,
        REVIEW_SQL,
        DESIRED_STATE_SQL,
        ENDED_SQL,
        MANAGED_SQL,
        BLOCKED_SQL,
        OPERATION_SQL,
        OPERATION_BOUND_SQL,
        ADOPTED_SQL,
        PUBLISHED_SQL,
        FAILED_SQL,
        RUN_ENQUEUED_SQL,
        CHUNK_DRAINED_SQL,
        RUN_SETTLED_SQL,
    ];
    let mut incumbent = String::from(TEXT[0]);
    for (sql, text) in statements.iter().zip(&TEXT[1..]) {
        incumbent.push_str(&format!("`{sql}`{text}"));
    }
    assert_eq!(TEXT.len(), statements.len() + 1);
    assert_eq!(incumbent, STATE);
}

#[test]
fn the_connection_handlers_are_the_incumbent_text() {
    for pinned in [
        format!("    \"channels.connection.connected\": async (event) => {{\n      const data = record(event.data);\n      await db.query(\n        `{CONNECTED_SQL}`,\n        [\n          data.connectionId,\n          data.accountId,\n          data.providerKey,\n          data.environment,\n          event.timing.recordedAt,\n          event.streamVersion,\n        ],\n      );\n    }},\n"),
        "    \"channels.connection.activated\": async (event) => projectConnectionStatus(db, event, \"active\"),\n    \"channels.connection.paused\": async (event) => projectConnectionStatus(db, event, \"paused\"),\n    \"channels.connection.resumed\": async (event) => projectConnectionStatus(db, event, \"active\"),\n    \"channels.connection.disconnected\": async (event) => projectConnectionStatus(db, event, \"disconnected\"),\n  };\n".to_owned(),
        format!("  const data = record(event.data);\n  await db.query(\n    `{CONNECTION_STATUS_SQL}`,\n    [data.connectionId, status, event.timing.recordedAt, event.streamVersion],\n  );\n"),
    ] {
        assert_eq!(FACTS.matches(&pinned).count(), 1, "{pinned}");
    }
}

#[test]
fn a_connection_fact_binds_its_members_and_status() {
    assert_eq!(
        one(
            "connection.connected",
            json!({"connectionId": "c", "accountId": 7, "providerKey": "ebay"})
        ),
        (CONNECTED_SQL, vec![s("c"), s("7"), s("ebay"), None])
    );
    for (kind, status) in [
        ("activated", "active"),
        ("paused", "paused"),
        ("resumed", "active"),
        ("disconnected", "disconnected"),
    ] {
        assert_eq!(
            one(&format!("connection.{kind}"), json!({"connectionId": "c"})),
            (CONNECTION_STATUS_SQL, vec![s("c"), s(status)])
        );
    }
}

#[test]
fn a_configuration_fact_binds_its_settings_and_mappings() {
    let settings = "channel-publication-configuration.settings-replaced";
    assert_eq!(
        one(
            settings,
            json!({"connectionId": "c", "settings": {
                "titlePrefix": "A", "titleSuffix": "", "descriptionFooter": "f",
                "categoryAllowlist": ["x", 1.0], "excludedListingIds": null,
                "publishQuantityCap": 4, "lowStockWithholdUnits": null, "priceIncreasePercent": 10
            }})
        ),
        (
            SETTINGS_SQL,
            vec![
                s("c"),
                s("A"),
                s(""),
                s("f"),
                s(r#"["x",1]"#),
                s("null"),
                s("4"),
                None,
                s("10"),
                None,
                None,
            ]
        )
    );
    let ruled = json!({"minimumPriceAmountMinor": 75, "unmatchedCondition": "skip"});
    let (_, values) = one(settings, json!({"settings": ruled}));
    assert_eq!(values[9..], [s("75"), s("skip")]);
    // Values without the members read are not a throw.
    for odd in [json!("text"), json!(5), json!(false), json!([])] {
        assert_eq!(
            one(settings, json!({"settings": odd})),
            (SETTINGS_SQL, vec![None; 11])
        );
    }
    assert_eq!(
        one(
            "channel-publication-configuration.shipped-message-replaced",
            json!({"connectionId": "c", "shippedMessage": {"enabled": true, "template": "t"}})
        ),
        (SHIPPED_MESSAGE_SQL, vec![s("c"), s("true"), s("t")])
    );
    let recorded = "channel-publication-configuration.mapping-candidate-recorded";
    let writes = planned(
        recorded,
        json!({"connectionId": "c", "provenance": "operator", "candidates": [
            {"dimension": "category", "sourceKey": "k", "proposedTargetKey": null,
             "confidenceTier": "high", "evidence": {"b": 1, "a": 2}},
            "text"
        ]}),
    )
    .unwrap();
    let at = [s(AT), s("4")];
    let bound = |values: &[Option<String>]| [values, &at].concat();
    assert_eq!(
        writes,
        [
            Statement {
                sql: CANDIDATE_SQL,
                values: bound(&[
                    s("c"),
                    s("category"),
                    s("k"),
                    None,
                    s("high"),
                    s("operator"),
                    s(r#"{"a":2,"b":1}"#)
                ]),
            },
            Statement {
                sql: CANDIDATE_SQL,
                values: bound(&[s("c"), None, None, None, None, s("operator"), None]),
            },
        ]
    );
    for none in [
        json!({}),
        json!({"candidates": {"0": {}}}),
        json!({"candidates": []}),
    ] {
        assert_eq!(planned(recorded, none), Ok(vec![]));
    }
    assert_eq!(
        one(
            "channel-publication-configuration.mapping-review-decided",
            json!({"connectionId": "c", "dimension": "d", "sourceKey": "k", "targetKey": "t",
                "confidenceTier": "manual", "reviewStatus": "accepted", "evidence": null})
        ),
        (
            REVIEW_SQL,
            vec![
                s("c"),
                s("d"),
                s("k"),
                s("t"),
                s("manual"),
                s("accepted"),
                s("null")
            ]
        )
    );
}

#[test]
fn a_link_fact_binds_its_desired_state() {
    let desired = "channel-listing.desired-state-changed";
    let payload = json!({"connectionId": "c", "listingId": "l", "channelListingId": "k",
        "desiredStateSequence": 4.0, "listingRevision": 2, "desiredStateHash": "h", "intent": "publish"});
    assert_eq!(
        one(desired, payload.clone()),
        (
            DESIRED_STATE_SQL,
            vec![
                s("c"),
                s("l"),
                s("k"),
                s("4"),
                s("2"),
                s("h"),
                s("publish"),
                s(&chase_sets_projection_runner::js::stringify(&payload))
            ]
        )
    );
    // Only the committed stream version itself passes the incumbent's `!==`.
    for sequence in [json!(5), json!("4"), json!(null), json!([4]), json!(4.5)] {
        assert_eq!(
            planned(
                desired,
                json!({"desiredStateSequence": sequence, "listingId": []})
            ),
            Err(Stop::Poison)
        );
    }
    assert_eq!(planned(desired, json!({})), Err(Stop::Poison));
    let link = json!({"connectionId": "c", "listingId": "l", "channelListingId": "k",
        "externalListingId": "e", "reasons": ["r"]});
    assert_eq!(
        one("channel-listing.existing-ended", link.clone()),
        (ENDED_SQL, vec![s("c"), s("l")])
    );
    assert_eq!(
        one("channel-listing.existing-managed", link.clone()),
        (MANAGED_SQL, vec![s("c"), s("l"), s("k"), s("e"), None])
    );
    assert_eq!(
        one("channel-listing.publication-blocked", link),
        (BLOCKED_SQL, vec![s("c"), s("l"), s("k"), s(r#"["r"]"#)])
    );
}

/// Each publication binds its operation, reads the binding back, then writes
/// its outcome on the Link.
#[test]
fn a_publication_writes_its_operation_then_its_link() {
    let recorded = "channel-listing.publication-recorded";
    let reported = |outcome: Value, extra: Value| {
        let mut payload = json!({"operationId": "op", "channelListingId": "k",
            "reportedDesiredStateSequence": 3, "reportedListingRevision": 2,
            "outcome": outcome});
        payload
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        planned(recorded, payload)
    };
    let succeeded = json!({"kind": "succeeded", "externalListingId": "e", "externalOfferId": null, "providerRevision": 5});
    let hash = json!({"reportedDesiredStateHash": "h"});
    let bound =
        r#"{"channelListingId":"k","desiredStateHash":"h","listingRevision":2,"sequence":3}"#;
    let unhashed = r#"{"channelListingId":"k","listingRevision":2,"sequence":3}"#;
    let adopted = json!({"reportedDesiredStateHash": "h", "adoption": "identity-adopted"});
    let pushed = vec![s("e"), None, s("5")];
    for (outcome, extra, sql, reported_values, binding) in [
        (
            succeeded.clone(),
            hash.clone(),
            PUBLISHED_SQL,
            pushed.clone(),
            bound,
        ),
        (
            succeeded.clone(),
            json!({"adoption": "other"}),
            PUBLISHED_SQL,
            pushed.clone(),
            unhashed,
        ),
        (succeeded, adopted.clone(), ADOPTED_SQL, pushed, bound),
        (
            json!({"kind": "rejected", "code": "c1"}),
            adopted,
            FAILED_SQL,
            vec![s("c1")],
            bound,
        ),
        (
            json!({"kind": "rejected"}),
            hash.clone(),
            FAILED_SQL,
            vec![None],
            bound,
        ),
        (
            json!({"kind": "timed-out", "code": []}),
            hash.clone(),
            FAILED_SQL,
            vec![s("outcome-unknown")],
            bound,
        ),
        (
            json!("succeeded"),
            hash.clone(),
            FAILED_SQL,
            vec![s("outcome-unknown")],
            bound,
        ),
        (
            json!({"kind": ["succeeded"]}),
            hash,
            FAILED_SQL,
            vec![s("outcome-unknown")],
            bound,
        ),
    ] {
        let hash = (binding == bound).then(|| "h".to_owned());
        let operation = vec![s("op"), s("k"), s("3"), s("2"), hash];
        let link = [
            vec![s("k"), s("op")],
            reported_values,
            vec![s(binding), s(AT), s("4")],
        ]
        .concat();
        assert_eq!(
            reported(outcome, extra),
            Ok(vec![
                Statement {
                    sql: OPERATION_SQL,
                    values: [operation.clone(), vec![s(AT)]].concat(),
                },
                Statement {
                    sql: OPERATION_BOUND_SQL,
                    values: operation,
                },
                Statement { sql, values: link },
            ])
        );
    }
}

#[test]
fn a_reconciliation_fact_binds_its_run() {
    let run = json!({"runId": "r", "connectionId": "c", "scope": "account", "scopeKey": "a",
        "toCursor": null, "processedCount": 3, "remaining": false});
    assert_eq!(
        one("channel-listing-reconciliation.run-enqueued", run.clone()),
        (RUN_ENQUEUED_SQL, vec![s("r"), s("c"), s("account"), s("a")])
    );
    assert_eq!(
        one("channel-listing-reconciliation.chunk-drained", run),
        (CHUNK_DRAINED_SQL, vec![s("r"), None, s("3"), s("false")])
    );
    for (outcome, bound) in [
        (
            json!({"kind": "failed", "code": "x", "processedCount": 9}),
            [s("failed"), s("x"), s("0")],
        ),
        (
            json!({"kind": "complete", "code": "x", "processedCount": 9}),
            [s("complete"), None, s("9")],
        ),
        (json!({"kind": "complete"}), [s("complete"), None, None]),
        (json!({"kind": 5, "code": []}), [s("5"), None, s("0")]),
        (json!("failed"), [None, None, s("0")]),
    ] {
        assert_eq!(
            one(
                "channel-listing-reconciliation.run-settled",
                json!({"runId": "r", "outcome": outcome})
            ),
            (RUN_SETTLED_SQL, [vec![s("r")], bound.to_vec()].concat())
        );
    }
}

/// A null or absent nested value throws in the incumbent, whatever else the
/// payload holds; a bind this port does not coerce stalls.
#[test]
fn a_null_member_quarantines_and_an_uncoerced_one_stalls() {
    for (kind, member) in [
        (
            "channel-publication-configuration.settings-replaced",
            "settings",
        ),
        (
            "channel-publication-configuration.shipped-message-replaced",
            "shippedMessage",
        ),
        ("channel-listing.publication-recorded", "outcome"),
        ("channel-listing-reconciliation.run-settled", "outcome"),
    ] {
        for payload in [
            json!({"connectionId": [], "operationId": [], "runId": []}),
            json!({"connectionId": [], "operationId": [], "runId": [], member: null}),
        ] {
            assert_eq!(planned(kind, payload), Err(Stop::Poison), "{kind}");
        }
    }
    assert_eq!(
        planned(
            "channel-publication-configuration.mapping-candidate-recorded",
            json!({"candidates": [{"dimension": []}, null]})
        ),
        Err(Stop::Poison)
    );
    for (kind, payload, member) in [
        (
            "connection.connected",
            json!({"accountId": {}}),
            "accountId",
        ),
        (
            "connection.paused",
            json!({"connectionId": []}),
            "connectionId",
        ),
        (
            "channel-publication-configuration.settings-replaced",
            json!({"settings": {"titlePrefix": []}}),
            "titlePrefix",
        ),
        (
            "channel-publication-configuration.mapping-candidate-recorded",
            json!({"candidates": [{"sourceKey": {}}]}),
            "sourceKey",
        ),
        (
            "channel-listing.desired-state-changed",
            json!({"desiredStateSequence": 4, "intent": []}),
            "intent",
        ),
        (
            "channel-listing.publication-recorded",
            json!({"outcome": {"kind": "succeeded", "externalOfferId": {}}}),
            "externalOfferId",
        ),
        (
            "channel-listing-reconciliation.run-settled",
            json!({"outcome": {"kind": "failed", "code": []}}),
            "code",
        ),
    ] {
        assert_eq!(
            planned(kind, payload),
            Err(Stop::Coercion(member)),
            "{kind}"
        );
    }
    for kind in STATE_EVENT_TYPES {
        for payload in [Value::Null, json!("x"), json!([1])] {
            assert_eq!(
                plan(Group::State, &fact_on("s", kind, payload)),
                Err(Stop::Data)
            );
        }
    }
}

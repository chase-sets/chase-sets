use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, stream: &str, version: i64, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version,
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

fn filing(extra: Value) -> Value {
    let mut data = json!({
        "appealId": "apl_1",
        "tenantId": "tnt_1",
        "accountId": "acc_1",
        "action": {
            "appealableActionId": "enf_1",
            "source": "identity.account.suspended",
            "sourceStreamId": "identity.account-acc_1",
            "sourceStreamVersion": 3
        },
        "statement": "Please review",
        "filedByUserId": "usr_1"
    });
    for (key, value) in extra.as_object().unwrap() {
        data[key] = value.clone();
    }
    data
}

const STREAM: &str = "platform-operations.account-appeal-apl_1";

fn planned(kind: &str, stream: &str, version: i64, data: Value) -> Plan {
    plan(&fact(kind, stream, version, data)).unwrap().unwrap()
}

fn data_of(plan: Plan) -> Map<String, Value> {
    match plan {
        Plan::File { appeal, data } => {
            assert_eq!(appeal, "apl_1");
            data
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(
        REPLAY.checkpoint,
        format!("{PROJECTION}:platform-operations:v1")
    );
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:platform-operations.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Platform Operations' worker
/// graph declares it, so a change there fails here.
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

/// Platform Operations declares a replay-only group over the two tables,
/// with no revision of its own, read from itself, and registers the
/// projection's own handlers.
#[test]
fn the_context_declares_the_subscription_reset_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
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
    assert!(groups[0].get("optionalSourceContextNames").is_none());
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(true));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let subscriptions: Vec<&Value> = context["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 1);
    assert_eq!(subscriptions[0]["subscriptionName"], json!(SUBSCRIPTION));
    assert_eq!(subscriptions[0]["sourceContextName"], json!(REPLAY.source));
    assert!(subscriptions[0].get("sourceContextMount").is_none());
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(
        subscriptions[0]["projectionHandlerSetNames"],
        json!([PROJECTION])
    );
    assert!(subscriptions[0].get("streamPrefixes").is_none());
    assert!(subscriptions[0].get("filterToEventTypes").is_none());
    let index = include_str!("../../../../../index.ts");
    assert_eq!(
        index
            .matches("        \"platform-operations.account-appeal-projection\": () => buildAccountAppealProjectionHandlers(services.db),\n")
            .count(),
        1
    );
}

/// The incumbent's projection, byte for byte from its name to its handler
/// set: the statements, their binds, the version barrier and how each
/// value is derived. The registry projection after it is another group.
#[test]
fn the_handlers_are_the_incumbent_text() {
    let file = include_str!("../../projection.ts");
    let start = file
        .find("export const ACCOUNT_APPEAL_PROJECTION_NAME")
        .unwrap();
    let end = file
        .find("export function buildAccountAppealProjectionHandlerSet")
        .unwrap();
    assert_eq!(
        &file[start..end],
        format!(
            r##"export const ACCOUNT_APPEAL_PROJECTION_NAME = "account-appeal-projection";
export const ACCOUNT_APPEAL_PROJECTION_EVENT_TYPES = [
  "platform-operations.account-appeal.filed",
  "platform-operations.account-appeal.review-started",
  "platform-operations.account-appeal.outcome-recorded",
  "platform-operations.account-appeal.withdrawn",
] as const;

/** The seller model is deliberately an exact allowlist: internal operator fields never land here. */
export const ACCOUNT_APPEAL_SELLER_HISTORY_COLUMNS = [
  "appeal_id",
  "tenant_id",
  "account_id",
  "appealable_action_id",
  "appealable_action_source",
  "appealable_action_source_stream_id",
  "appealable_action_source_stream_version",
  "statement",
  "filed_by_user_id",
  "status",
  "outcome",
  "rationale",
  "stream_version",
] as const;

export const ACCOUNT_APPEAL_OPERATOR_HISTORY_COLUMNS = [
  ...ACCOUNT_APPEAL_SELLER_HISTORY_COLUMNS,
  "note",
  "operator_user_id",
] as const;

const ACCOUNT_APPEAL_STREAM_PREFIX = "platform-operations.account-appeal-";

type AppealProjectionRow = Readonly<{{ stream_version: number }}>;

function appealIdFromStream(event: Readonly<{{ streamId: string }}>): string {{
  if (!event.streamId.startsWith(ACCOUNT_APPEAL_STREAM_PREFIX)) {{
    throw new Error(`Account appeal projection received an invalid stream ${{event.streamId}}.`);
  }}
  const appealId = event.streamId.slice(ACCOUNT_APPEAL_STREAM_PREFIX.length);
  if (!appealId) throw new Error("Account appeal projection received an empty appeal id.");
  return appealId;
}}

function appealData(event: Readonly<{{ data: Record<string, unknown> }}>): Record<string, unknown> {{
  return event.data;
}}

async function projectionVersion(db: PgQueryable, table: string, appealId: string): Promise<number | null> {{
  const result = await db.query<AppealProjectionRow>(`SELECT stream_version FROM ${{table}} WHERE appeal_id = $1`, [
    appealId,
  ]);
  const version = result.rows[0]?.stream_version;
  return version === undefined ? null : Number(version);
}}

async function projectionAppealId(db: PgQueryable, streamKey: string): Promise<string> {{
  const result = await db.query<{{ appeal_id: string }}>(
    `{APPEAL_ID_SQL}`,
    [streamKey],
  );
  return result.rows[0]?.appeal_id ?? streamKey;
}}

async function assertProjectionVersion(
  db: PgQueryable,
  appealId: string,
  eventVersion: number,
): Promise<"apply" | "noop"> {{
  const [sellerVersion, operatorVersion] = await Promise.all([
    projectionVersion(db, "platform_operations_account_appeal_seller_history", appealId),
    projectionVersion(db, "platform_operations_account_appeal_operator_history", appealId),
  ]);
  if (
    sellerVersion !== null &&
    operatorVersion !== null &&
    sellerVersion >= eventVersion &&
    operatorVersion >= eventVersion
  )
    return "noop";
  if (sellerVersion === null || operatorVersion === null || sellerVersion !== operatorVersion) {{
    throw new Error(`Account appeal projection version gap for ${{appealId}} at ${{eventVersion}}.`);
  }}
  if (sellerVersion !== eventVersion - 1) {{
    throw new Error(
      `Account appeal projection version gap for ${{appealId}}: stored ${{sellerVersion}}, event ${{eventVersion}}.`,
    );
  }}
  return "apply";
}}

async function insertFiled(
  db: PgQueryable,
  event: Extract<AccountAppealEvent, {{ type: "platform-operations.account-appeal.filed" }}>,
) {{
  const data = event.data;
  const action = data.action;
  const values = [
    data.appealId,
    data.tenantId,
    data.accountId,
    action.appealableActionId,
    action.source,
    action.sourceStreamId,
    action.sourceStreamVersion,
    data.statement,
    data.filedByUserId,
    "filed",
    null,
    null,
    1,
  ];
  await db.query(
    `{SELLER_INSERT_SQL}`,
    values,
  );
  await db.query(
    `{OPERATOR_INSERT_SQL}`,
    [...values, null, null],
  );
}}

async function updateTransition(
  db: PgQueryable,
  appealId: string,
  eventVersion: number,
  status: string,
  outcome: string | null = null,
  rationale: string | null = null,
  note: string | null = null,
  operatorUserId: string | null = null,
): Promise<void> {{
  const version = await assertProjectionVersion(db, appealId, eventVersion);
  if (version === "noop") return;
  const seller = await db.query(
    `{SELLER_UPDATE_SQL}`,
    [appealId, status, outcome, rationale, eventVersion, eventVersion - 1],
  );
  if (seller.rowCount !== 1)
    throw new Error(`Account appeal projection update lost its seller version barrier for ${{appealId}}.`);
  const operator = await db.query(
    `{OPERATOR_UPDATE_SQL}`,
    [appealId, status, outcome, rationale, eventVersion, note, operatorUserId, eventVersion - 1],
  );
  if (operator.rowCount !== 1)
    throw new Error(`Account appeal projection update lost its operator version barrier for ${{appealId}}.`);
}}

/** Same-context projection for the private appeal lifecycle; every write uses the runner transaction. */
export function buildAccountAppealProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {{
  const project: ProjectorHandler = async (event, context) => {{
    const projectionDb = resolveProjectionDb(context, db);
    const streamKey = appealIdFromStream(event);
    if (event.type === "platform-operations.account-appeal.filed") {{
      const appealId = event.data.appealId;
      if (typeof appealId !== "string" || !appealId) {{
        throw new Error("Account appeal filing must include a nonempty appeal id.");
      }}
      if (event.streamVersion !== 1) throw new Error(`Account appeal filing must start at version 1 for ${{appealId}}.`);
      const existing = await projectionVersion(
        projectionDb,
        "platform_operations_account_appeal_seller_history",
        appealId,
      );
      if (existing !== null) {{
        if (existing >= event.streamVersion) return;
        throw new Error(`Account appeal projection version gap for ${{appealId}}.`);
      }}
      await insertFiled(
        projectionDb,
        event as unknown as Extract<AccountAppealEvent, {{ type: "platform-operations.account-appeal.filed" }}>,
      );
      return;
    }}
    const appealId = await projectionAppealId(projectionDb, streamKey);
    if (event.type === "platform-operations.account-appeal.review-started") {{
      await updateTransition(projectionDb, appealId, event.streamVersion, "in-review");
    }} else if (event.type === "platform-operations.account-appeal.outcome-recorded") {{
      const data = appealData(event);
      await updateTransition(
        projectionDb,
        appealId,
        event.streamVersion,
        String(data.outcome),
        String(data.outcome),
        String(data.rationale),
        String(data.note),
        String(data.operatorUserId),
      );
    }} else if (event.type === "platform-operations.account-appeal.withdrawn") {{
      await updateTransition(projectionDb, appealId, event.streamVersion, "withdrawn");
    }}
  }};
  return Object.fromEntries(ACCOUNT_APPEAL_PROJECTION_EVENT_TYPES.map((eventType) => [eventType, project]));
}}

"##
        )
    );
    // The interpolated version read, for each table.
    for (sql, table) in [
        (SELLER_VERSION_SQL, OWNED_TABLES[0]),
        (OPERATOR_VERSION_SQL, OWNED_TABLES[1]),
    ] {
        assert_eq!(
            sql,
            format!("SELECT stream_version FROM {table} WHERE appeal_id = $1")
        );
    }
}

#[test]
fn a_filing_inserts_both_rows_at_version_one() {
    let data = data_of(planned(FILED, STREAM, 1, filing(json!({}))));
    let [seller, operator] = inserts("apl_1", &data).unwrap().unwrap();
    let values = vec![
        s("apl_1"),
        s("tnt_1"),
        s("acc_1"),
        s("enf_1"),
        s("identity.account.suspended"),
        s("identity.account-acc_1"),
        s("3"),
        s("Please review"),
        s("usr_1"),
        s("filed"),
        None,
        None,
        s("1"),
    ];
    assert_eq!(
        seller,
        Statement {
            sql: SELLER_INSERT_SQL,
            values: values.clone()
        }
    );
    let mut with_operator = values;
    with_operator.extend([None, None]);
    assert_eq!(
        operator,
        Statement {
            sql: OPERATOR_INSERT_SQL,
            values: with_operator
        }
    );
}

#[test]
fn a_filing_binds_members_as_node_postgres_would() {
    let values = |extra: Value| {
        let data = data_of(planned(FILED, STREAM, 1, filing(extra)));
        inserts("apl_1", &data).map(|v| v.map(|[seller, _]| seller.values))
    };
    // Missing or null members bind NULL; numbers and booleans their text.
    let mut missing = filing(json!({ "tenantId": null, "statement": true }));
    missing.as_object_mut().unwrap().remove("accountId");
    let data = data_of(planned(FILED, STREAM, 1, missing));
    let [seller, _] = inserts("apl_1", &data).unwrap().unwrap();
    assert_eq!(seller.values[1], None);
    assert_eq!(seller.values[2], None);
    assert_eq!(seller.values[7], s("true"));
    assert_eq!(
        values(json!({ "filedByUserId": 1.5e21 })).unwrap().unwrap()[8],
        s("1.5e+21")
    );
    // A non-object action has none of the members: each binds NULL.
    for action in [json!("enf_1"), json!(7), json!(false), json!(["enf_1"])] {
        let bound = values(json!({ "action": action.clone() }))
            .unwrap()
            .unwrap();
        assert_eq!(bound[3..7], [None, None, None, None], "{action}");
    }
    // A null or missing action throws reading its id, before any bind.
    assert_eq!(
        values(json!({ "action": null, "tenantId": ["x"] })),
        Ok(None)
    );
    let mut absent = filing(json!({}));
    absent.as_object_mut().unwrap().remove("action");
    let data = data_of(planned(FILED, STREAM, 1, absent));
    assert_eq!(inserts("apl_1", &data), Ok(None));
    // An array or object member stalls rather than bind a different text.
    assert_eq!(
        values(json!({ "tenantId": ["x"] })),
        Err(Stop::Bind("tenantId"))
    );
    assert_eq!(
        values(json!({ "action": { "sourceStreamVersion": { "a": 1 } } })),
        Err(Stop::Bind("sourceStreamVersion"))
    );
}

#[test]
fn a_filing_throws_without_a_text_id_or_off_version_one() {
    for id in [
        json!(null),
        json!(""),
        json!(7),
        json!(["apl_1"]),
        json!({}),
    ] {
        assert_eq!(
            planned(FILED, STREAM, 1, filing(json!({ "appealId": id.clone() }))),
            Plan::Throw,
            "{id}"
        );
    }
    let mut missing = filing(json!({}));
    missing.as_object_mut().unwrap().remove("appealId");
    assert_eq!(planned(FILED, STREAM, 1, missing), Plan::Throw);
    for version in [0, 2, 9] {
        assert_eq!(
            planned(FILED, STREAM, version, filing(json!({}))),
            Plan::Throw
        );
    }
    // The filing's own id is used, not the stream's.
    let data = filing(json!({ "appealId": "apl_other" }));
    assert!(matches!(
        planned(FILED, STREAM, 1, data),
        Plan::File { appeal, .. } if appeal == "apl_other"
    ));
    assert_eq!(filed(1), Decision::Noop);
    assert_eq!(filed(4), Decision::Noop);
    assert_eq!(filed(0), Decision::Throw);
}

#[test]
fn a_stream_outside_the_prefix_or_without_an_id_throws_first() {
    for kind in EVENT_TYPES {
        for stream in [
            "platform-operations.account-appeal-",
            "platform-operations.account-appeal",
            "other.account-appeal-apl_1",
            "",
        ] {
            assert_eq!(planned(kind, stream, 1, filing(json!({}))), Plan::Throw);
        }
    }
}

#[test]
fn transitions_carry_their_status_and_operator_fields() {
    let transition = |kind: &str, data: Value| match planned(kind, STREAM, 3, data) {
        Plan::Transition {
            key,
            version,
            change,
        } => {
            assert_eq!((key.as_str(), version), ("apl_1", 3));
            change
        }
        other => panic!("{other:?}"),
    };
    assert_eq!(
        transition(REVIEW_STARTED, json!({ "outcome": "upheld" })),
        Change::status("in-review")
    );
    assert_eq!(
        transition(WITHDRAWN, json!({})),
        Change::status("withdrawn")
    );
    assert_eq!(
        transition(
            OUTCOME_RECORDED,
            json!({ "outcome": "upheld", "rationale": "ok", "note": "n", "operatorUserId": "usr_op" })
        ),
        Change {
            status: "upheld".into(),
            outcome: s("upheld"),
            rationale: s("ok"),
            note: s("n"),
            operator: s("usr_op"),
        }
    );
    // String(value): undefined, null and other members as JavaScript renders them.
    assert_eq!(
        transition(
            OUTCOME_RECORDED,
            json!({ "rationale": null, "note": [1, null, [2, "x"], {}], "operatorUserId": { "a": 1 } })
        ),
        Change {
            status: "undefined".into(),
            outcome: s("undefined"),
            rationale: s("null"),
            note: s("1,,2,x,[object Object]"),
            operator: s("[object Object]"),
        }
    );
    assert_eq!(js_string(Some(&json!(false))), "false");
    assert_eq!(js_string(Some(&json!(1e21))), "1e+21");
    assert_eq!(js_string(Some(&json!([]))), "");
    // The stream key can name the action appealed rather than the appeal.
    assert!(matches!(
        planned(WITHDRAWN, "platform-operations.account-appeal-enf_9", 2, json!({})),
        Plan::Transition { key, .. } if key == "enf_9"
    ));
}

#[test]
fn the_updates_bind_both_versions() {
    let change = Change {
        status: "modified".into(),
        outcome: s("modified"),
        rationale: s("r"),
        note: None,
        operator: s("usr_op"),
    };
    assert_eq!(
        change.updates("apl_1", 4),
        [
            Statement {
                sql: SELLER_UPDATE_SQL,
                values: vec![
                    s("apl_1"),
                    s("modified"),
                    s("modified"),
                    s("r"),
                    s("4"),
                    s("3")
                ],
            },
            Statement {
                sql: OPERATOR_UPDATE_SQL,
                values: vec![
                    s("apl_1"),
                    s("modified"),
                    s("modified"),
                    s("r"),
                    s("4"),
                    None,
                    s("usr_op"),
                    s("3")
                ],
            },
        ]
    );
}

#[test]
fn the_version_barrier_is_the_incumbents() {
    // Both at or past the event: done.
    assert_eq!(decide(Some(3), Some(3), 3), Decision::Noop);
    assert_eq!(decide(Some(5), Some(4), 3), Decision::Noop);
    // Both one behind and equal: apply.
    assert_eq!(decide(Some(2), Some(2), 3), Decision::Apply);
    // A missing row, a split or a gap: throw.
    for (seller, operator) in [
        (None, Some(2)),
        (Some(2), None),
        (None, None),
        (Some(2), Some(3)),
        (Some(3), Some(2)),
        (Some(1), Some(1)),
        (Some(4), Some(2)),
    ] {
        assert_eq!(
            decide(seller, operator, 3),
            Decision::Throw,
            "{seller:?} {operator:?}"
        );
    }
}

#[test]
fn other_types_pass_by() {
    for kind in [
        "platform-operations.account-appeal.created",
        "identity.account.suspended",
    ] {
        assert_eq!(plan(&fact(kind, STREAM, 1, json!(1))), Ok(None));
    }
}

#[test]
fn a_non_object_payload_stalls() {
    for kind in EVENT_TYPES {
        for payload in [json!(null), json!("x"), json!([1]), json!(3)] {
            assert_eq!(plan(&fact(kind, STREAM, 1, payload)), Err(Stop::Data));
        }
    }
}

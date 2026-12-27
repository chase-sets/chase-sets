use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const RECORDED: &str = "2026-12-02T03:04:05.678Z";
/// The incumbent's digest of FALLBACK's tuple.
const FALLBACK_DIGEST: &str = "81cd5e517e7c32c621db3290ace013c0d9ab50d890a4ebebd1b655c0d1f83a64";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "channels.tcgplayer-sync-run-run_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: RECORDED.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.into())
}

fn member(kind: &str, i: usize) -> Value {
    let composed = kind == "composed";
    let mut member = json!({
        "operationId": format!("op_{i}"),
        "attemptId": format!("att_{i}"),
        "claimGeneration": 1,
        "reservationId": "res_1",
        "channelListingId": format!("chl_{i}"),
        "listingId": format!("lst_{i}"),
        "desiredStateSequence": 2,
        "listingRevision": 3,
        "payloadDigest": "b".repeat(64),
        "ordinal": i,
        "memberKind": kind,
        "externalKey": format!("product:{i}"),
        "conditionText": "Near Mint",
        "basisSnapshotId": "snp_1",
        "basisSnapshotGeneration": 4,
        "basisTotalQuantity": 2,
        "basisPriceAmountMinor": 100,
        "targetQuantity": if composed { 1 } else { 2 },
        "targetPriceAmountMinor": if composed { 125 } else { 100 },
        "csvRow": null,
        "refusalReason": null,
        "mappingDimension": null,
        "mappingSourceKey": null,
    });
    match kind {
        "composed" => {
            member["csvRow"] = json!({
                "TCGplayer Id": "1",
                "Add to Quantity": "-1",
                "TCG Marketplace Price": "1.25",
            });
        }
        "refused" => member["refusalReason"] = json!("staged-basis-row-absent"),
        _ => member["providerAction"] = json!("not-attempted-already-satisfied"),
    }
    member
}

fn fallback() -> Value {
    json!({
        "policyKey": "channels.tcgplayer-manual-claim-lease",
        "value": {"leaseMs": 1_800_000},
        "source": "fallback",
        "documentId": null,
        "effectiveFrom": null,
        "effectiveUntil": null,
        "resolvedAt": AT,
        "digest": FALLBACK_DIGEST,
    })
}

/// A manual run over a snapshot, with one member of each kind.
fn composed() -> Value {
    json!({
        "run": {
            "runId": "run_1",
            "revision": 0,
            "sequence": 7,
            "connectionId": "chn_1",
            "providerKey": "tcgplayer",
            "reservationId": "res_1",
            "claimant": {"claimantKind": "manual", "claimantId": "usr_1"},
            "leaseExpiresAt": "2026-12-01T00:30:00.000Z",
            "manualClaimLeasePolicySnapshot": fallback(),
            "state": "composed",
            "basisSnapshotId": "snp_1",
            "basisSnapshotGeneration": 4,
            "basisKind": "snapshot",
            "basisDigest": null,
            "verificationSnapshotId": null,
            "verificationSnapshotGeneration": null,
            "uploadAttemptedAt": null,
            "uploadFileName": null,
            "importSummary": null,
            "stagedReadback": null,
            "createdAt": AT,
            "updatedAt": AT,
            "membershipCompleteness": {"kind": "complete", "total": 3},
            "members": [member("composed", 0), member("already-satisfied", 1), member("refused", 2)],
        },
        "csvHeader": ["TCGplayer Id", "Add to Quantity", "TCG Marketplace Price"],
    })
}

fn legacy() -> Value {
    let mut payload = composed();
    let run = payload["run"].as_object_mut().unwrap();
    for key in ["basisKind", "basisDigest", "stagedReadback"] {
        run.remove(key);
    }
    payload
}

/// A run bound to a connector's readback.
fn bound() -> Value {
    let digest = "0123456789abcdef".repeat(4);
    let mut payload = composed();
    let run = &mut payload["run"];
    for (key, value) in [
        (
            "claimant",
            json!({"claimantKind": "connector", "claimantId": "con_1"}),
        ),
        ("manualClaimLeasePolicySnapshot", Value::Null),
        ("state", json!("awaiting-verification")),
        ("basisSnapshotId", Value::Null),
        ("basisSnapshotGeneration", Value::Null),
        ("basisKind", json!("connector-readback")),
        ("basisDigest", json!(digest)),
        ("uploadAttemptedAt", json!("2026-12-01T00:01:00Z")),
        (
            "uploadFileName",
            json!("chase-sets-staged-0123456789abcdef.csv"),
        ),
        (
            "membershipCompleteness",
            json!({"kind": "complete", "total": 2}),
        ),
        (
            "members",
            json!([member("composed", 0), member("already-satisfied", 1)]),
        ),
    ] {
        run[key] = value;
    }
    for member in run["members"].as_array_mut().unwrap() {
        member["basisSnapshotId"] = Value::Null;
        member["basisSnapshotGeneration"] = Value::Null;
    }
    payload
}

fn staged(kind: &str) -> Value {
    let counts = json!({"preRows": 10, "postRows": 11, "members": 1});
    if kind == "outcome-unknown" {
        json!({"kind": kind, "reason": "id-set-changed", "counts": counts})
    } else {
        json!({"kind": kind, "counts": counts})
    }
}

fn live(kind: &str) -> Value {
    let counts = json!({"postRows": 11, "members": 2, "soldUnits": 1});
    if kind == "outcome-unknown" {
        json!({"kind": kind, "reason": "price-mismatch", "counts": counts})
    } else {
        json!({"kind": kind, "counts": counts})
    }
}

fn summary() -> Value {
    json!({
        "fileName": "upload.csv",
        "dateImportedText": "12/1/2026",
        "numberOfProducts": 1,
        "recordedAt": AT,
    })
}

/// A transition with no evidence and no readback key.
fn transitioned(from: &str, to: &str) -> Value {
    json!({
        "runId": "run_1",
        "reservationId": "res_1",
        "expectedRevision": 2,
        "fromState": from,
        "toState": to,
        "verificationSnapshotId": null,
        "verificationSnapshotGeneration": null,
        "uploadAttemptedAt": null,
        "uploadFileName": null,
        "importSummary": null,
    })
}

fn uploaded() -> Value {
    let payload = transitioned("claimed", "awaiting-verification");
    let payload = with(payload, "/uploadAttemptedAt", Some(json!(AT)));
    with(payload, "/uploadFileName", Some(json!("upload.csv")))
}

fn verified(to: &str) -> Value {
    let payload = transitioned("awaiting-verification", to);
    let payload = with(payload, "/verificationSnapshotId", Some(json!("snp_2")));
    let payload = with(payload, "/verificationSnapshotGeneration", Some(json!(5)));
    with(payload, "/importSummary", Some(summary()))
}

fn move_admitted() -> Value {
    json!({
        "runId": "run_1",
        "reservationId": "res_1",
        "expectedRevision": 0,
        "stagedReadback": staged("applied"),
        "moveAttemptedAt": "2026-12-01T00:02:00.5+00:00",
    })
}

/// The payload with the member at the path replaced or added, or removed for `None`.
fn with(mut payload: Value, path: &str, value: Option<Value>) -> Value {
    let (parent, key) = path.rsplit_once('/').unwrap();
    match payload.pointer_mut(parent).unwrap() {
        Value::Object(fields) => {
            match value {
                Some(value) => fields.insert(key.into(), value),
                None => fields.remove(key),
            };
        }
        Value::Array(items) => items[key.parse::<usize>().unwrap()] = value.unwrap(),
        _ => panic!("{path}"),
    }
    payload
}

#[track_caller]
fn planned(kind: &str, payload: Value) -> Plan {
    match plan(&fact(kind, payload.clone())) {
        Ok(Some(plan)) => plan,
        stopped => panic!("{kind} {stopped:?} {payload}"),
    }
}

#[track_caller]
fn refused(kind: &str, payload: Value) {
    assert_eq!(
        plan(&fact(kind, payload.clone())),
        Err(Stop::Poison),
        "{kind} {payload}"
    );
}

/// Each payload every kind of fact is accepted with.
fn accepted() -> Vec<(&'static str, Value)> {
    vec![
        (COMPOSED, composed()),
        (COMPOSED, legacy()),
        (CONNECTOR_BOUND, bound()),
        (MOVE_ADMITTED, move_admitted()),
        (TRANSITIONED, transitioned("composed", "claimed")),
        (TRANSITIONED, uploaded()),
        (TRANSITIONED, verified("applied")),
    ]
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:channels:v1"));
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
    // An undeclared revision is 1.
    assert_eq!(groups[0].get("projectionRevision"), None);
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    assert!(include_str!("../../../api/runtime.ts").contains(
        r#"    createProjectionHandlerSet({
      projectionName: "tcgplayer-csv-projection",
      handlers: buildTcgplayerCsvProjectionHandlers(dependencies.db),
      streamPrefixes: ["channels.tcgplayer-sync-run-"],
    }),"#
    ));
}

/// Every statement with its binds is the incumbent text this crate ports, in
/// its order, so a change to any of them fails until the port is revisited.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    let version = format!(
        r#"    "{VERSION_SQL}",
    [data.runId],
  );
  if (!existing.rows[0] || Number(existing.rows[0].last_stream_version) < streamVersion) {{
"#
    );
    let mut from = 0;
    for text in [
        format!(
            "    `{CREATE_SQL}`,\n{}",
            r#"    [
      run.runId,
      run.sequence,
      run.connectionId,
      run.reservationId,
      run.claimant.claimantKind,
      run.claimant.claimantId,
      run.leaseExpiresAt,
      run.manualClaimLeasePolicySnapshot === null ? null : JSON.stringify(run.manualClaimLeasePolicySnapshot),
      run.basisSnapshotId,
      run.basisSnapshotGeneration,
      JSON.stringify(data.csvHeader),
      run.members.length,
      digest,
      run.createdAt,
      streamVersion,
      run.state,
      run.uploadAttemptedAt,
      run.uploadFileName,
      run.basisKind,
      run.basisDigest,
    ],
  );
  if (inserted.rowCount === 1) {
    await insertMembers(db, run.runId, run.members);
    return;
  }
"#
        ),
        format!(
            r#"  }}>("{HELD_SQL}", [
    run.runId,
  ]);
  const row = existing.rows[0];
  if (
    !row ||
    row.reservation_id !== run.reservationId ||
    row.member_count !== run.members.length ||
    row.member_digest !== digest ||
    Number(row.last_stream_version) < streamVersion
  ) {{
"#
        ),
        format!(
            "    `{TRANSITION_SQL}`,\n{}",
            r#"    [
      data.runId,
      data.reservationId,
      data.expectedRevision,
      data.fromState,
      data.toState,
      recordedAt,
      data.uploadAttemptedAt,
      data.verificationSnapshotId,
      data.verificationSnapshotGeneration,
      data.uploadFileName,
      data.importSummary === null ? null : JSON.stringify(data.importSummary),
      streamVersion,
      data.stagedReadback === null ? null : JSON.stringify(data.stagedReadback),
      data.liveReadback === undefined ? null : JSON.stringify(data.liveReadback),
    ],
  );
  if (updated.rowCount === 1) return;
"#
        ),
        version.clone(),
        format!(
            "    `{MOVE_SQL}`,\n{}",
            r#"    [
      data.runId,
      data.reservationId,
      data.expectedRevision,
      recordedAt,
      JSON.stringify(data.stagedReadback),
      data.moveAttemptedAt,
      streamVersion,
    ],
  );
  if (updated.rowCount === 1) return;
"#
        ),
        version,
        format!(
            "    `{MEMBERS_SQL}`,\n{}",
            "    [\n      runId,\n      JSON.stringify(\n        members.map((member) => ({\n"
        ),
    ] {
        let at = incumbent[from..]
            .find(&text)
            .unwrap_or_else(|| panic!("{text}"));
        from += at + text.len();
    }
    assert_eq!(incumbent.matches("db.query").count(), 7);
    // The recordset names each member field's column.
    let recordset = &incumbent[from..];
    for (key, column) in MEMBER_COLUMNS {
        assert!(
            recordset.contains(&format!("          {column}: member.{key},\n")),
            "{key}"
        );
    }
    assert!(recordset.contains(
        r#"          provider_action: member.memberKind === "already-satisfied" ? member.providerAction : null,
        })),
"#
    ));
    // Each of them, and the member kind that decides the provider action.
    assert_eq!(
        recordset.matches(": member.").count(),
        MEMBER_COLUMNS.len() + 1
    );
    assert_eq!(
        incumbent
            .matches(
                "const event = channelSyncRunEventCodec.decode({ eventType: transport.type, payload: transport.data });\n"
            )
            .count(),
        EVENT_TYPES.len()
    );
    for (kind, project, recorded) in [
        (COMPOSED, "Composed", false),
        (CONNECTOR_BOUND, "Composed", false),
        (MOVE_ADMITTED, "MoveAdmitted", true),
        (TRANSITIONED, "Transitioned", true),
    ] {
        let call = if recorded {
            format!(
                "      await projectChannelSyncRun{project}(\n        resolveProjectionDb(context, db),\n        event.data,\n        transport.streamVersion,\n        transport.timing.recordedAt,\n      );\n"
            )
        } else {
            format!(
                "      await projectChannelSyncRun{project}(resolveProjectionDb(context, db), event.data, transport.streamVersion);\n"
            )
        };
        let handler = format!("      if (event.type !== \"{kind}\") return;\n{call}");
        assert!(incumbent.contains(&handler), "{handler}");
    }
}

/// The incumbent source this crate ports as its own rules rather than as
/// text, by digest: from a marker to the next one, or to the end. A mismatch
/// means the port must be compared with the change before the digest moves.
#[test]
fn the_rules_are_the_incumbent_source() {
    let codec = include_str!("../../../domain/codec.ts");
    let validation = include_str!("../../../domain/validation.ts");
    let contracts = include_str!("../../../domain/contracts.ts");
    let lifecycle = include_str!("../../../domain/lifecycle.ts");
    let staged = include_str!(
        "../../../../connector-client/domain/tcgplayer-staged-import-readback-verdict.ts"
    );
    let live =
        include_str!("../../../../connector-client/domain/tcgplayer-live-move-readback-verdict.ts");
    let mut moved = Vec::new();
    for (name, source, from, to, digest) in [
        (
            "codec",
            codec,
            "export const channelSyncRunEventCodec",
            "",
            "283fed9d6e17f5c56aed62215bc4440a2578d3f6c8c40f0c4775738208197be9",
        ),
        (
            "validation",
            validation,
            "export function assertClosedRecord(",
            "",
            "56c91b4bce72afbd7be90ddcb6d8f8a3524faa157e6534c96a28486d52f1335f",
        ),
        (
            "member digest",
            include_str!("../../../domain/digest.ts"),
            "export function digestChannelSyncRunMembers(",
            "",
            "b7e691f5b379edf2cfb97c4849ff2c2697ce56cfc60b08a90dcfacc4a33ba851",
        ),
        (
            "refusal reasons",
            contracts,
            "export const tcgplayerLocalRefusalReasons = [",
            "export type TcgplayerComposedCsvRow",
            "87b0217c4d044e10301b29993579438b73844b3d7b8dbbb936d9c5cfe4798f45",
        ),
        (
            "states",
            contracts,
            "export const channelSyncRunStates = [",
            "/** The run's one journaled Live move",
            "e834ce1bf7a3f3829feef0b9c1a2ac1b7016774e2044dd60daffbd731b969f3e",
        ),
        (
            "lifecycle",
            lifecycle,
            "export const channelSyncRunTransitions",
            "export function deriveClaimedOperationOutcomes(",
            "a3d727cdfa2c63d683ce8174769999ad0d1c4b867274c7209307ddf72537a44b",
        ),
        (
            "terminal states",
            lifecycle,
            "export function isChannelSyncRunTerminalState(",
            "export function applicationMatchesSnapshot(",
            "6c18c39d6b7c21a966d43cd15efa7fa651b5c0066c68609f9cdab5e3e8668e7d",
        ),
        (
            "Staged limits",
            staged,
            "export const tcgplayerStagedImportReadbackLimits",
            "export type TcgplayerStagedImportReadbackRow",
            "8a7860abc95486646c78f64e38d5dcd2184ab3079817107a9a4a7f6f33ce0bf3",
        ),
        (
            "Staged verdict",
            staged,
            "const outcomeUnknownReasons",
            "export type TcgplayerStagedImportPreflight",
            "65157533d552260dfba55589638091d647ea84095c3b22dc5c05c0894992c26b",
        ),
        (
            "Live limits",
            live,
            "export const tcgplayerLiveMoveReadbackCeilings",
            "/** What a bound run's member must look like",
            "a3bb35d396acc0296e3cafdb1f1f5a2d6a83786ccb649d7d053155353a193598",
        ),
        (
            "Live reasons",
            live,
            "const liveMoveUnknownReasons",
            "const memberKeys",
            "1c838211ccd89f5a64be8e4fa2ab4c967c54765d18c3313bcc3ea53afe2efd21",
        ),
        (
            "Live verdict",
            live,
            "/** The closed persisted Live verdict grammar",
            "",
            "fc816688a4242dea1295827270dcace7d1f09f970063719016588c2751f39741",
        ),
    ] {
        let start = source.find(from).unwrap_or_else(|| panic!("{name}"));
        let rest = &source[start..];
        let end = if to.is_empty() {
            rest.len()
        } else {
            rest.find(to).unwrap_or_else(|| panic!("{name}"))
        };
        let found = sha256(&rest[..end]);
        if found != digest {
            moved.push(format!("{name} {found}"));
        }
    }
    assert!(moved.is_empty(), "{moved:#?}");
}

/// The incumbent's own digests of the same values.
#[test]
fn a_member_digest_is_the_incumbents() {
    let run = composed();
    assert_eq!(
        member_digest(&run["run"]["members"]),
        "5ab59a9b11d9f3ccfc6e040086182a33d775aa1b307df8bbbea93a06b844444c"
    );
    // Numbers, escapes, code point order past the surrogates and keys that
    // are, or only look like, array indexes.
    let tricky: Value = serde_json::from_str(
        r#"[{"b":1.0,"a":"\u001f\u2028\"x","csvRow":{"10":"ten","9":"nine","01":"lead","4294967294":"max","4294967295":"over","-1":"neg","Z":"z","a b":"s","\uff61":"half","\ud83d\ude00":"face","__proto__":"own"},"n":null,"t":true,"big":1e21,"small":1e-7}]"#,
    )
    .unwrap();
    assert_eq!(
        member_digest(&tricky),
        "f921ba965b04ef8366a876cfdaded7919007aad60c7d84027643a74bc03f047d"
    );
    // The same when they are given one at a time.
    for members in [&run["run"]["members"], &tricky, &json!([])] {
        let mut given = MemberDigest::default();
        let all = members.as_array().unwrap();
        all.iter().for_each(|member| given.push(member));
        assert_eq!(given.finish(), (all.len(), member_digest(members)));
    }
    for (key, index) in [
        ("0", Some(0)),
        ("4294967294", Some(4_294_967_294)),
        ("4294967295", None),
        ("01", None),
        ("+1", None),
        ("-1", None),
        ("", None),
        ("1.0", None),
    ] {
        assert_eq!(array_index(key), index, "{key}");
    }
}

#[test]
fn a_composed_run_binds_its_header_and_members() {
    let digest = "5ab59a9b11d9f3ccfc6e040086182a33d775aa1b307df8bbbea93a06b844444c";
    for payload in [composed(), legacy()] {
        let Plan::Create {
            insert,
            members,
            run,
            reservation,
            count,
            digest: planned_digest,
        } = planned(COMPOSED, payload)
        else {
            panic!("not a creation")
        };
        assert_eq!(
            (run.as_str(), reservation.as_str(), count),
            ("run_1", "res_1", 3)
        );
        assert_eq!(planned_digest, digest);
        assert_eq!(
            insert,
            Statement {
                sql: CREATE_SQL,
                values: vec![
                    s("run_1"),
                    s("7"),
                    s("chn_1"),
                    s("res_1"),
                    s("manual"),
                    s("usr_1"),
                    s("2026-12-01T00:30:00.000Z"),
                    Some(js::stringify(&fallback())),
                    s("snp_1"),
                    s("4"),
                    s(r#"["TCGplayer Id","Add to Quantity","TCG Marketplace Price"]"#),
                    s("3"),
                    s(digest),
                    s(AT),
                    s("4"),
                    s("composed"),
                    None,
                    None,
                    s("snapshot"),
                    None,
                ],
            }
        );
        assert_eq!(members.sql, MEMBERS_SQL);
        assert_eq!(members.values[0], s("run_1"));
        let rows: Value = serde_json::from_str(members.values[1].as_deref().unwrap()).unwrap();
        assert_eq!(
            rows[1],
            json!({
                "operation_id": "op_1",
                "ordinal": 1,
                "reservation_id": "res_1",
                "attempt_id": "att_1",
                "claim_generation": 1,
                "channel_listing_id": "chl_1",
                "listing_id": "lst_1",
                "desired_state_sequence": 2,
                "listing_revision": 3,
                "payload_digest": "b".repeat(64),
                "member_kind": "already-satisfied",
                "external_key": "product:1",
                "condition_text": "Near Mint",
                "basis_snapshot_id": "snp_1",
                "basis_snapshot_generation": 4,
                "basis_total_quantity": 2,
                "basis_price_amount_minor": 100,
                "target_quantity": 2,
                "target_price_amount_minor": 100,
                "csv_row_json": null,
                "refusal_reason": null,
                "mapping_dimension": null,
                "mapping_source_key": null,
                "provider_action": "not-attempted-already-satisfied",
            })
        );
        assert_eq!(rows[0]["csv_row_json"]["Add to Quantity"], json!("-1"));
        for i in [0, 2] {
            assert_eq!(rows[i]["provider_action"], Value::Null);
        }
    }
}

#[test]
fn a_bound_run_binds_its_upload_and_no_snapshot() {
    let Plan::Create { insert, count, .. } = planned(CONNECTOR_BOUND, bound()) else {
        panic!("not a creation")
    };
    assert_eq!(count, 2);
    assert_eq!(insert.values[4], s("connector"));
    assert_eq!(insert.values[7..10], [None, None, None]);
    assert_eq!(
        insert.values[15..],
        [
            s("awaiting-verification"),
            s("2026-12-01T00:01:00Z"),
            s("chase-sets-staged-0123456789abcdef.csv"),
            s("connector-readback"),
            Some("0123456789abcdef".repeat(4)),
        ]
    );
}

#[test]
fn a_change_binds_its_evidence() {
    let none = || None::<String>;
    let summary = r#"{"dateImportedText":"12/1/2026","fileName":"upload.csv","numberOfProducts":1,"recordedAt":"2026-12-01T00:00:00.000Z"}"#;
    let applied = r#"{"counts":{"members":1,"postRows":11,"preRows":10},"kind":"applied"}"#;
    let settled = with(
        transitioned("awaiting-live-verification", "applied"),
        "/liveReadback",
        Some(live("applied")),
    );
    let staged_applied = with(
        transitioned("awaiting-verification", "staged-applied"),
        "/stagedReadback",
        Some(staged("applied")),
    );
    for (payload, states, evidence) in [
        (
            transitioned("composed", "claimed"),
            ["composed", "claimed"],
            [none(), none(), none(), none(), none(), none(), none()],
        ),
        (
            uploaded(),
            ["claimed", "awaiting-verification"],
            [
                s(AT),
                none(),
                none(),
                s("upload.csv"),
                none(),
                none(),
                none(),
            ],
        ),
        (
            verified("application-unknown"),
            ["awaiting-verification", "application-unknown"],
            [
                none(),
                s("snp_2"),
                s("5"),
                none(),
                s(summary),
                none(),
                none(),
            ],
        ),
        (
            staged_applied,
            ["awaiting-verification", "staged-applied"],
            [none(), none(), none(), none(), none(), s(applied), none()],
        ),
        (
            settled,
            ["awaiting-live-verification", "applied"],
            [
                none(),
                none(),
                none(),
                none(),
                none(),
                none(),
                s(r#"{"counts":{"members":2,"postRows":11,"soldUnits":1},"kind":"applied"}"#),
            ],
        ),
    ] {
        let [at, snapshot, generation, file, summary, staged, live] = evidence;
        assert_eq!(
            planned(TRANSITIONED, payload),
            Plan::Change {
                update: Statement {
                    sql: TRANSITION_SQL,
                    values: vec![
                        s("run_1"),
                        s("res_1"),
                        s("2"),
                        s(states[0]),
                        s(states[1]),
                        s(RECORDED),
                        at,
                        snapshot,
                        generation,
                        file,
                        summary,
                        s("4"),
                        staged,
                        live,
                    ],
                },
                run: "run_1".into(),
            }
        );
    }
    assert_eq!(
        planned(MOVE_ADMITTED, move_admitted()),
        Plan::Change {
            update: Statement {
                sql: MOVE_SQL,
                values: vec![
                    s("run_1"),
                    s("res_1"),
                    s("0"),
                    s(RECORDED),
                    s(applied),
                    s("2026-12-01T00:02:00.5+00:00"),
                    s("4"),
                ],
            },
            run: "run_1".into(),
        }
    );
}

/// Every statement has as many placeholders as binds.
#[test]
fn the_binds_fill_the_placeholders() {
    let highest = |sql: &str| {
        (1..=99)
            .rev()
            .find(|n| sql.contains(&format!("${n}")))
            .unwrap()
    };
    for (kind, payload) in accepted() {
        let statements = match planned(kind, payload) {
            Plan::Create {
                insert, members, ..
            } => vec![insert, members],
            Plan::Change { update, .. } => vec![update],
        };
        for statement in statements {
            assert_eq!(statement.values.len(), highest(statement.sql), "{kind}");
        }
    }
}

/// Every field of every record is required, and no other is allowed.
#[test]
fn a_record_is_closed() {
    for (kind, payload) in accepted() {
        let mut records = vec![String::new()];
        for path in [
            "/run",
            "/run/claimant",
            "/run/manualClaimLeasePolicySnapshot",
            "/run/manualClaimLeasePolicySnapshot/value",
            "/run/membershipCompleteness",
            "/run/members/0",
            "/run/members/1",
            "/run/members/2",
            "/importSummary",
            "/stagedReadback",
            "/stagedReadback/counts",
        ] {
            if payload.pointer(path).is_some_and(Value::is_object) {
                records.push(path.to_owned());
            }
        }
        for record in records {
            let fields = payload.pointer(&record).unwrap().as_object().unwrap();
            for name in fields.keys() {
                refused(
                    kind,
                    with(payload.clone(), &format!("{record}/{name}"), None),
                );
            }
            refused(
                kind,
                with(
                    payload.clone(),
                    &format!("{record}/extra"),
                    Some(Value::Null),
                ),
            );
            if !record.is_empty() {
                for other in [json!([]), json!("x"), json!(1)] {
                    refused(kind, with(payload.clone(), &record, Some(other)));
                }
            }
        }
    }
}

#[test]
fn a_run_field_is_checked_as_the_incumbent_does() {
    let long = "a".repeat(513);
    let wide = "\u{1f600}".repeat(256);
    let max = json!(MAX_SAFE);
    let over: Value = serde_json::from_str("9007199254740993").unwrap();
    // Refused in a composed run and in a bound one.
    for (path, value) in [
        ("/run/runId", json!("")),
        ("/run/runId", json!(long)),
        ("/run/connectionId", json!(7)),
        ("/run/reservationId", json!("res_2")),
        ("/run/revision", json!(1)),
        ("/run/sequence", json!(0)),
        ("/run/sequence", json!(1.5)),
        ("/run/sequence", json!("1")),
        ("/run/sequence", over),
        ("/run/providerKey", json!("ebay")),
        ("/run/claimant/claimantKind", json!("worker")),
        ("/run/claimant/claimantId", json!("")),
        ("/run/leaseExpiresAt", json!("2026-12-01T00:30:00")),
        ("/run/leaseExpiresAt", json!("2026-12-01T00:30:00z")),
        ("/run/createdAt", Value::Null),
        ("/run/updatedAt", json!("2026-12-01")),
        ("/run/state", json!("claimed")),
        ("/run/verificationSnapshotId", json!("snp_2")),
        ("/run/verificationSnapshotGeneration", json!(5)),
        ("/run/importSummary", summary()),
        ("/run/stagedReadback", staged("applied")),
        (
            "/run/membershipCompleteness/kind",
            json!("bounded-incomplete"),
        ),
        ("/run/membershipCompleteness/total", json!(1)),
        ("/run/members", json!([])),
        ("/run/members/1/operationId", json!("op_0")),
        ("/run/members/1/reservationId", json!("res_2")),
        ("/run/members/1/ordinal", json!(2)),
        ("/run/members/0/attemptId", json!("")),
        ("/run/members/0/channelListingId", json!(long)),
        ("/run/members/0/listingId", Value::Null),
        ("/run/members/0/claimGeneration", json!(0)),
        ("/run/members/0/desiredStateSequence", json!(-1)),
        ("/run/members/0/listingRevision", json!(0.5)),
        ("/run/members/0/payloadDigest", json!("B".repeat(64))),
        ("/run/members/0/payloadDigest", json!("b".repeat(63))),
        ("/run/members/0/memberKind", json!("skipped")),
        ("/run/members/0/externalKey", Value::Null),
        ("/run/members/0/basisSnapshotId", json!("snp_9")),
        ("/run/members/0/basisSnapshotGeneration", json!(9)),
        ("/run/members/0/targetQuantity", json!(-1)),
        ("/run/members/0/basisPriceAmountMinor", json!(null)),
        ("/run/members/0/csvRow", Value::Null),
        ("/run/members/0/csvRow", json!(["1"])),
        ("/run/members/0/csvRow/TCGplayer Id", json!(1)),
        (
            "/run/members/0/refusalReason",
            json!("staged-basis-row-absent"),
        ),
        ("/run/members/0/mappingSourceKey", json!("k")),
        ("/run/members/1/csvRow", json!({})),
        ("/run/members/1/providerAction", json!("attempted")),
        ("/run/members/1/targetQuantity", json!(3)),
        ("/run/members/1/targetPriceAmountMinor", json!(101)),
        ("/csvHeader", json!("TCGplayer Id")),
        ("/csvHeader/0", json!(1)),
    ] {
        refused(COMPOSED, with(composed(), path, Some(value.clone())));
        refused(CONNECTOR_BOUND, with(bound(), path, Some(value)));
    }
    // Refused in a composed run only, or accepted there.
    for (path, value) in [
        ("/run/basisKind", json!("connector-readback")),
        ("/run/basisDigest", json!("0".repeat(64))),
        ("/run/basisSnapshotId", Value::Null),
        ("/run/basisSnapshotGeneration", json!(0)),
        ("/run/uploadAttemptedAt", json!(AT)),
        ("/run/uploadFileName", json!("upload.csv")),
        ("/run/manualClaimLeasePolicySnapshot", Value::Null),
        ("/run/members/2/refusalReason", json!("other")),
        ("/run/members/2/refusalReason", Value::Null),
        ("/run/members/2/csvRow", json!({})),
        ("/run/members/2/mappingDimension", json!("category")),
        ("/run/members/2/mappingSourceKey", json!("k")),
    ] {
        refused(COMPOSED, with(composed(), path, Some(value)));
    }
    for (path, value) in [
        ("/run/runId", json!(wide)),
        ("/run/sequence", max),
        ("/run/sequence", json!(7.0)),
        ("/run/revision", json!(-0.0)),
        ("/run/members/0/conditionText", json!({"any": 1})),
        ("/run/members/0/csvRow", json!({})),
        ("/run/members/2/externalKey", json!([1])),
        ("/run/members/2/basisSnapshotId", json!("snp_9")),
        ("/run/members/2/targetQuantity", json!("many")),
        ("/csvHeader", json!([])),
    ] {
        planned(COMPOSED, with(composed(), path, Some(value)));
    }
    // `String(value)` of a one-element array is that element.
    for (dimension, accepted) in [
        (json!("condition"), true),
        (json!(["attribute"]), true),
        (json!([["category"]]), true),
        (json!(["category", "condition"]), false),
        (json!([]), false),
        (json!("set"), false),
        (json!(1), false),
    ] {
        let payload = with(
            with(
                composed(),
                "/run/members/2/mappingDimension",
                Some(dimension),
            ),
            "/run/members/2/mappingSourceKey",
            Some(json!("k")),
        );
        if accepted {
            planned(COMPOSED, payload);
        } else {
            refused(COMPOSED, payload);
        }
    }
    // A connector may hold a snapshot run, without a lease policy.
    let connector = with(
        composed(),
        "/run/claimant/claimantKind",
        Some(json!("connector")),
    );
    refused(COMPOSED, connector.clone());
    planned(
        COMPOSED,
        with(
            connector,
            "/run/manualClaimLeasePolicySnapshot",
            Some(Value::Null),
        ),
    );
}

#[test]
fn a_bound_run_is_checked_as_the_incumbent_does() {
    refused(COMPOSED, bound());
    refused(CONNECTOR_BOUND, composed());
    refused(CONNECTOR_BOUND, legacy());
    for (path, value) in [
        ("/run/basisKind", json!("snapshot")),
        ("/run/basisDigest", Value::Null),
        ("/run/basisDigest", json!("0".repeat(63))),
        ("/run/basisSnapshotId", json!("snp_1")),
        ("/run/basisSnapshotGeneration", json!(4)),
        ("/run/uploadAttemptedAt", Value::Null),
        ("/run/uploadAttemptedAt", json!("2026-12-01T00:30:00.001Z")),
        ("/run/uploadFileName", json!("upload.csv")),
        ("/run/manualClaimLeasePolicySnapshot", fallback()),
        ("/run/members/0/csvRow/Rarity", json!("Rare")),
        (
            "/run/members/0/csvRow",
            json!({"TCGplayer Id": "1", "Add to Quantity": "1", "Rarity": ""}),
        ),
        ("/csvHeader/0", json!("")),
        ("/csvHeader/0", json!("Add to Quantity")),
        ("/csvHeader/0", json!("a".repeat(257))),
        ("/csvHeader", json!([])),
        (
            "/csvHeader",
            json!(["TCGplayer Id", "Add to Quantity", "Price"]),
        ),
    ] {
        refused(CONNECTOR_BOUND, with(bound(), path, Some(value)));
    }
    let only = |members: Value| {
        let total = json!(members.as_array().unwrap().len());
        with(
            with(bound(), "/run/members", Some(members)),
            "/run/membershipCompleteness/total",
            Some(total),
        )
    };
    let mut satisfied = bound()["run"]["members"][1].clone();
    satisfied["ordinal"] = json!(0);
    refused(CONNECTOR_BOUND, only(json!([satisfied])));
    let mut unmatched = member("refused", 1);
    unmatched["basisSnapshotId"] = Value::Null;
    unmatched["basisSnapshotGeneration"] = Value::Null;
    refused(
        CONNECTOR_BOUND,
        only(json!([bound()["run"]["members"][0], unmatched])),
    );
    // The upload may be recorded as the lease expires.
    planned(
        CONNECTOR_BOUND,
        with(
            bound(),
            "/run/uploadAttemptedAt",
            Some(json!("2026-12-01T00:30:00Z")),
        ),
    );
    // 64 columns, and no more.
    for (extra, accepted) in [(61, true), (62, false)] {
        let mut payload = bound();
        for i in 0..extra {
            let column = format!("Column {i}");
            payload["csvHeader"]
                .as_array_mut()
                .unwrap()
                .push(json!(column));
            payload["run"]["members"][0]["csvRow"][&column] = json!("");
        }
        if accepted {
            planned(CONNECTOR_BOUND, payload);
        } else {
            refused(CONNECTOR_BOUND, payload);
        }
    }
}

/// A policy with the incumbent's digest of its own tuple.
fn signed(changes: Value) -> Value {
    let mut policy = fallback();
    for (key, value) in changes.as_object().unwrap() {
        policy[key] = value.clone();
    }
    let tuple = [
        "policyKey",
        "value",
        "source",
        "documentId",
        "effectiveFrom",
        "effectiveUntil",
        "resolvedAt",
    ]
    .map(|key| format!("\"{key}\":{}", policy[key]))
    .join(",");
    policy["digest"] = json!(sha256(&format!("{{{tuple}}}")));
    policy
}

#[test]
fn a_lease_policy_is_signed_and_inside_its_window() {
    let run = |policy: Value| {
        with(
            composed(),
            "/run/manualClaimLeasePolicySnapshot",
            Some(policy),
        )
    };
    let policy = |changes: Value| {
        let mut all = json!({
            "source": "policy",
            "documentId": "doc_1",
            "effectiveFrom": "2026-11-01T00:00:00Z",
            "effectiveUntil": "2026-12-01T00:00:00.001Z",
        });
        for (key, value) in changes.as_object().unwrap() {
            all[key] = value.clone();
        }
        signed(all)
    };
    // The incumbent's digests.
    assert_eq!(signed(json!({})), fallback());
    assert_eq!(
        policy(json!({}))["digest"],
        json!("9cd71113ee8341551b2b5fd85a9d28e9c74548beebc2ad3df1eecf089715cb56")
    );
    for accepted in [
        fallback(),
        signed(json!({"value": {"leaseMs": 60_000}})),
        signed(json!({"value": {"leaseMs": 7_200_000}})),
        policy(json!({})),
        policy(json!({"effectiveUntil": null})),
        policy(json!({"effectiveFrom": AT})),
    ] {
        planned(COMPOSED, run(accepted));
    }
    for unsigned in [
        signed(json!({"value": {"leaseMs": 59_999}})),
        signed(json!({"value": {"leaseMs": 7_200_001}})),
        signed(json!({"policyKey": "channels.other"})),
        signed(json!({"source": "default"})),
        signed(json!({"documentId": "doc_1"})),
        signed(json!({"effectiveFrom": AT})),
        signed(json!({"effectiveUntil": AT})),
        signed(json!({"resolvedAt": "2026-12-01"})),
        policy(json!({"documentId": ""})),
        policy(json!({"documentId": null})),
        policy(json!({"effectiveFrom": null})),
        policy(json!({"effectiveFrom": "2026-12-01T00:00:00.001Z"})),
        policy(json!({"effectiveUntil": AT})),
        with(fallback(), "/digest", Some(json!("0".repeat(64)))),
        with(fallback(), "/digest", Some(Value::Null)),
    ] {
        refused(COMPOSED, run(unsigned));
    }
}

/// Exactly the pairs `transitionTrigger` names, with the evidence each allows.
#[test]
fn a_transition_is_one_the_lifecycle_decides() {
    let states = [
        "composed",
        "claimed",
        "awaiting-verification",
        "awaiting-live-verification",
        "applied",
        "validation-rejected",
        "application-unknown",
        "superseded",
        "stale-basis",
        "abandoned",
        "staged-applied",
        "other",
    ];
    // Without evidence: a lapse, a claim or a change of basis.
    let mut plain = Vec::new();
    for from in states {
        for to in states {
            if plan(&fact(TRANSITIONED, transitioned(from, to))).is_ok() {
                plain.push([from, to]);
            }
        }
    }
    assert_eq!(
        plain,
        [
            ["composed", "claimed"],
            ["composed", "superseded"],
            ["composed", "stale-basis"],
            ["composed", "abandoned"],
            ["claimed", "validation-rejected"],
            ["claimed", "stale-basis"],
            ["claimed", "abandoned"],
            // The codec admits a snapshot run's result without its proof.
            ["awaiting-verification", "applied"],
            ["awaiting-verification", "application-unknown"],
            ["awaiting-live-verification", "application-unknown"],
        ]
    );
    // Each kind of evidence, and the pairs that may carry it.
    let evidence: [(&str, Value, &[[&str; 2]]); 9] = [
        (
            "upload",
            json!({"uploadAttemptedAt": AT, "uploadFileName": "upload.csv"}),
            &[
                ["claimed", "awaiting-verification"],
                // Without a snapshot, a verification may record one.
                ["awaiting-verification", "applied"],
                ["awaiting-verification", "application-unknown"],
            ],
        ),
        (
            "summary",
            json!({"importSummary": summary()}),
            &[
                ["awaiting-verification", "applied"],
                ["awaiting-verification", "application-unknown"],
            ],
        ),
        (
            "snapshot",
            json!({"verificationSnapshotId": "snp_2", "verificationSnapshotGeneration": 5}),
            &[],
        ),
        (
            "snapshot and summary",
            json!({"verificationSnapshotId": "snp_2", "verificationSnapshotGeneration": 5, "importSummary": summary()}),
            &[
                ["awaiting-verification", "applied"],
                ["awaiting-verification", "application-unknown"],
            ],
        ),
        (
            "proven Staged",
            json!({"stagedReadback": staged("applied")}),
            &[
                ["awaiting-verification", "applied"],
                ["awaiting-verification", "application-unknown"],
                ["awaiting-verification", "staged-applied"],
            ],
        ),
        (
            "unknown Staged",
            json!({"stagedReadback": staged("outcome-unknown")}),
            &[["awaiting-verification", "application-unknown"]],
        ),
        (
            "diverged Staged",
            json!({"stagedReadback": staged("basis-diverged")}),
            &[],
        ),
        (
            "proven Live",
            json!({"liveReadback": live("applied")}),
            &[["awaiting-live-verification", "applied"]],
        ),
        (
            "unknown Live",
            json!({"liveReadback": live("outcome-unknown")}),
            &[["awaiting-live-verification", "application-unknown"]],
        ),
    ];
    for (name, fields, pairs) in evidence {
        let mut found = Vec::new();
        for from in states {
            for to in states {
                let mut payload = transitioned(from, to);
                for (key, value) in fields.as_object().unwrap() {
                    payload[key] = value.clone();
                }
                if plan(&fact(TRANSITIONED, payload)).is_ok() {
                    found.push([from, to]);
                }
            }
        }
        assert_eq!(found, pairs, "{name}");
    }
    // A null Staged key is no verdict; a null Live one is not a verdict.
    let pair = || transitioned("composed", "claimed");
    planned(
        TRANSITIONED,
        with(pair(), "/stagedReadback", Some(Value::Null)),
    );
    refused(
        TRANSITIONED,
        with(pair(), "/liveReadback", Some(Value::Null)),
    );
    for (path, value) in [
        ("/runId", json!("")),
        ("/reservationId", Value::Null),
        ("/expectedRevision", json!(-1)),
        ("/verificationSnapshotId", Value::Null),
        ("/verificationSnapshotGeneration", Value::Null),
        ("/verificationSnapshotGeneration", json!(0)),
        ("/uploadAttemptedAt", json!(AT)),
        ("/uploadFileName", json!("upload.csv")),
        ("/importSummary/fileName", json!("a".repeat(257))),
        ("/importSummary/dateImportedText", json!("")),
        ("/importSummary/numberOfProducts", json!(1_000_001)),
        ("/importSummary/recordedAt", json!("12/1/2026")),
    ] {
        refused(TRANSITIONED, with(verified("applied"), path, Some(value)));
    }
    refused(
        TRANSITIONED,
        with(uploaded(), "/uploadFileName", Some(json!("a".repeat(257)))),
    );
}

#[test]
fn a_verdict_is_closed_and_bounded() {
    for kind in ["outcome-unknown", "basis-diverged"] {
        refused(
            MOVE_ADMITTED,
            with(move_admitted(), "/stagedReadback", Some(staged(kind))),
        );
    }
    assert_eq!(
        staged_verdict(&staged("basis-diverged")),
        Some("basis-diverged")
    );
    assert_eq!(live_verdict(&live("basis-diverged")), None);
    for reason in STAGED_REASONS {
        let verdict = with(staged("outcome-unknown"), "/reason", Some(json!(reason)));
        assert_eq!(staged_verdict(&verdict), Some("outcome-unknown"));
        assert_eq!(
            live_verdict(&with(
                live("outcome-unknown"),
                "/reason",
                Some(json!(reason))
            ))
            .is_some(),
            LIVE_REASONS.contains(&reason)
        );
    }
    for reason in LIVE_REASONS {
        let verdict = with(live("outcome-unknown"), "/reason", Some(json!(reason)));
        assert_eq!(live_verdict(&verdict), Some(false));
    }
    for (count, value, accepted) in [
        ("preRows", json!(100_000), true),
        ("preRows", json!(100_001), false),
        ("postRows", json!(0), true),
        ("postRows", json!(-1), false),
        ("members", json!(500), true),
        ("members", json!(501), false),
        ("members", json!(0), true),
        ("members", json!("1"), false),
    ] {
        let verdict = with(staged("applied"), &format!("/counts/{count}"), Some(value));
        assert_eq!(staged_verdict(&verdict).is_some(), accepted, "{verdict}");
    }
    for (count, value, accepted) in [
        ("postRows", json!(200_000), true),
        ("postRows", json!(200_001), false),
        ("members", json!(500), true),
        ("members", json!(501), false),
        ("members", json!(0), false),
        ("soldUnits", json!(500_000_000), true),
        ("soldUnits", json!(500_000_001), false),
        ("soldUnits", json!(0.5), false),
    ] {
        let verdict = with(live("applied"), &format!("/counts/{count}"), Some(value));
        assert_eq!(live_verdict(&verdict).is_some(), accepted, "{verdict}");
    }
}

/// A zoned time the shared parser does not read stalls an otherwise accepted
/// fact. Another broken rule still quarantines it.
#[test]
fn an_unread_time_stalls() {
    let unread = json!("2026-12-01T24:00:00Z");
    for (kind, payload, path) in [
        (COMPOSED, composed(), "/run/leaseExpiresAt"),
        (COMPOSED, composed(), "/run/createdAt"),
        (COMPOSED, composed(), "/run/updatedAt"),
        (CONNECTOR_BOUND, bound(), "/run/uploadAttemptedAt"),
        (MOVE_ADMITTED, move_admitted(), "/moveAttemptedAt"),
        (TRANSITIONED, uploaded(), "/uploadAttemptedAt"),
        (
            TRANSITIONED,
            verified("applied"),
            "/importSummary/recordedAt",
        ),
    ] {
        let payload = with(payload, path, Some(unread.clone()));
        assert_eq!(
            plan(&fact(kind, payload.clone())),
            Err(Stop::Time),
            "{path}"
        );
        refused(kind, with(payload, "/extra", Some(Value::Null)));
    }
    let policy = signed(json!({"resolvedAt": unread}));
    let payload = with(
        composed(),
        "/run/manualClaimLeasePolicySnapshot",
        Some(policy),
    );
    assert_eq!(plan(&fact(COMPOSED, payload)), Err(Stop::Time));
}

/// The incumbent quarantines the malformed zoned times V8 does not read. This
/// side stalls on them too, because V8's legacy parser reads others that look
/// no better (`(x) 1Z`).
#[test]
fn a_malformed_zoned_time_stalls_rather_than_guessing() {
    for text in ["soonZ", "2026-12-01T10:00:00+99:99", "(x) 1Z"] {
        let payload = with(composed(), "/run/createdAt", Some(json!(text)));
        assert_eq!(plan(&fact(COMPOSED, payload)), Err(Stop::Time), "{text}");
    }
}

/// A time that is not text, or names no zone, quarantines the stream as the
/// incumbent's codec does. It never reaches a bind as NULL.
#[test]
fn a_time_without_a_zone_is_refused() {
    for (kind, payload, path) in [
        (COMPOSED, composed(), "/run/leaseExpiresAt"),
        (COMPOSED, composed(), "/run/createdAt"),
        (COMPOSED, composed(), "/run/updatedAt"),
        (CONNECTOR_BOUND, bound(), "/run/uploadAttemptedAt"),
        (MOVE_ADMITTED, move_admitted(), "/moveAttemptedAt"),
        (TRANSITIONED, uploaded(), "/uploadAttemptedAt"),
        (
            TRANSITIONED,
            verified("applied"),
            "/importSummary/recordedAt",
        ),
    ] {
        for value in [
            json!("soon"),
            json!("2026-12-01T10:00:00"),
            json!(""),
            json!(123),
            json!(true),
            json!([AT]),
            json!({}),
            Value::Null,
        ] {
            refused(kind, with(payload.clone(), path, Some(value)));
        }
    }
}

#[test]
fn other_types_are_passed_over() {
    for kind in ["channels.tcgplayer-sync-run.renamed", "channels.unhandled"] {
        assert_eq!(plan(&fact(kind, json!(3))), Ok(None));
    }
}

/// A payload that is not an object stalls; the incumbent's page read refuses it.
#[test]
fn a_payload_that_is_not_an_object_stops() {
    for payload in [json!(null), json!([1]), json!("x"), json!(1)] {
        for kind in EVENT_TYPES {
            assert_eq!(plan(&fact(kind, payload.clone())), Err(Stop::Data));
        }
    }
}

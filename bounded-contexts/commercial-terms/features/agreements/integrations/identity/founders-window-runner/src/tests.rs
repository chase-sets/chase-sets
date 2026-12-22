use super::*;
use serde_json::{Value, json};

const FROM: &str = "2026-07-01T00:00:00.000Z";
const UNTIL: &str = "2026-08-30T00:00:00.000Z";

fn fact(kind: &str, stream: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: "2026-07-01T00:00:01.000Z".into(),
        occurred_at: "2026-07-01T00:00:00.000Z".into(),
        trace_id: None,
    }
}

fn opened(stream: &str, from: Value, until: Value) -> Fact {
    fact(
        OPENED,
        stream,
        json!({ "betaAccessStartedAt": from, "foundersWindowEndsAt": until }),
    )
}

fn asked(id: &str) -> Command {
    command(&opened(
        &format!("identity.account-{id}"),
        json!(FROM),
        json!(UNTIL),
    ))
    .unwrap()
    .unwrap()
}

fn recorded(id: Value, status: &str, from: Value, until: Value) -> Fact {
    fact(
        WINDOW_RECORDED,
        "commercial-terms.policy-window-x",
        json!({ "documentId": id, "status": status, "effectiveFrom": from, "effectiveUntil": until }),
    )
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:identity:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:commercial-terms.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Commercial Terms' worker graph
/// declares it, so a change there fails here. So is the checkpoint of the
/// group that writes the account pages.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let runner = |projection: &str| {
        let found: Vec<&Value> = contract["runners"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| s["projectionName"] == json!(projection))
            .collect();
        assert_eq!(found.len(), 1);
        found[0]
    };
    let s = runner(PROJECTION);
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
    let handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(handlers, EVENT_TYPES);
    let accounts = runner("commercial-terms-account-projection");
    assert_eq!(accounts["checkpointKey"], json!(ACCOUNTS_CHECKPOINT));
    assert_eq!(accounts["sourceContextName"], json!(REPLAY.source));
    assert!(
        accounts["eventTypes"]
            .as_array()
            .unwrap()
            .contains(&json!(OPENED))
    );
}

/// Commercial Terms declares a replay-only reaction that owns no table, with no
/// revision of its own.
#[test]
fn the_context_declares_the_reaction_and_its_reset() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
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
}

/// The statements and constants this port carries are the incumbent's text.
#[test]
fn the_statements_and_the_document_are_the_incumbents() {
    let once = |text: &str, pinned: &str| assert_eq!(text.matches(pinned).count(), 1, "{pinned}");
    let agreements = include_str!("../../../../read-model/queries.ts");
    once(agreements, &format!("`{ACCOUNT_SQL}`,\n    [accountId],"));
    let policies = include_str!(
        "../../../../../../../../infrastructure/platform-policy/queries.ts"
    );
    once(
        policies,
        &format!(
            "`{OVERLAP_SQL}`,\n    [params.policyKey, params.effectiveFrom, params.effectiveUntil, params.excludeDocumentId ?? null],"
        ),
    );
    let terms = include_str!("../../../../../../support/runtime-support/terms-policy.ts");
    once(
        terms,
        &format!("const AGREEMENT_SCHEMA_SUMMARY =\n  \"{SCHEMA_SUMMARY}\";"),
    );
    let handler = include_str!("../../founders-window-reaction.ts");
    for pinned in [
        "return `cag_fnd_${accountId.replace(/^acc_/, \"\")}`;",
        "          agreementId: foundersWindowAgreementId(accountId),
          label: \"Founders window\",
          accountId,
          marketplaceSalesFeePercentageBps: 0,
          marketplaceSalesFeeFixedAmount: \"0.00\",
          status: \"active\",
          effectiveFrom: data.betaAccessStartedAt,
          effectiveUntil: data.foundersWindowEndsAt,
          createdByUserId: event.audit.performedByUserId,
        },
        context,",
    ] {
        once(handler, pinned);
    }
}

#[test]
fn an_opened_window_names_its_agreement_and_policy() {
    let asked = asked("acc_01ABC_x");
    assert_eq!(asked.account, "acc_01ABC_x");
    assert_eq!(asked.agreement, "cag_fnd_01ABC_x");
    assert_eq!(
        asked.agreement_stream(),
        "commercial-terms.agreement-cag_fnd_01ABC_x"
    );
    assert_eq!(
        asked.window_stream(),
        "commercial-terms.policy-window-commercial-terms.agreement.acc-01abc-x"
    );
    assert_eq!(asked.binds(), Ok([Some(FROM), Some(UNTIL)]));
}

/// The account is trimmed as JavaScript trims, but the agreement is named from
/// the id as the stream holds it.
#[test]
fn a_padded_account_keeps_its_padding_in_the_agreement_id() {
    let asked = asked(" acc_1\u{feff}");
    assert_eq!(asked.account, "acc_1");
    assert_eq!(asked.agreement, "cag_fnd_ acc_1\u{feff}");
    let [window, document] = asked.decide(&[], " usr_1 ").unwrap();
    assert_eq!(
        window.payload["documentId"],
        json!("cag_fnd_ acc_1\u{feff}")
    );
    assert_eq!(document.payload["documentId"], json!("cag_fnd_ acc_1"));
    assert_eq!(document.payload["actorUserId"], json!("usr_1"));
}

#[test]
fn a_new_window_decides_its_record_and_its_document() {
    let [window, document] = asked("acc_1").decide(&[], "usr_1").unwrap();
    assert_eq!(
        (window.kind, window.payload),
        (
            WINDOW_RECORDED,
            json!({ "documentId": "cag_fnd_1", "status": "active", "effectiveFrom": FROM, "effectiveUntil": UNTIL })
        )
    );
    assert_eq!(
        (document.kind, document.payload),
        (
            DOCUMENT_CREATED,
            json!({
                "documentId": "cag_fnd_1",
                "policyKey": "commercial-terms.agreement.acc-1",
                "contextName": "commercial-terms",
                "schemaSummary": SCHEMA_SUMMARY,
                "status": "active",
                "value": {
                    "label": "Founders window",
                    "accountId": "acc_1",
                    "marketplaceSalesFeePercentageBps": 0,
                    "marketplaceSalesFeeFixedAmount": "0.00",
                },
                "effectiveFrom": FROM,
                "effectiveUntil": UNTIL,
                "actorUserId": "usr_1",
            })
        )
    );
}

#[test]
fn an_account_the_incumbent_refuses_throws_and_a_non_object_payload_stalls() {
    for stream in [
        "identity.user-usr_1",
        "identity.account-",
        "identity.account-org_1",
        "identity.account-acc_a.1",
        "identity.account-acc_a..b",
        "identity.account-acc_é",
        "identity.account-acc_a b",
    ] {
        assert_eq!(
            command(&opened(stream, json!(FROM), json!(UNTIL))),
            Err(Stop::Poison),
            "{stream}"
        );
    }
    // A dotted account is one more segment, and the Kelvin sign lowers to k.
    assert_eq!(
        asked("acc_a.b").policy_key,
        "commercial-terms.agreement.acc-a.b"
    );
    assert_eq!(
        asked("acc_\u{212a}").policy_key,
        "commercial-terms.agreement.acc-k"
    );
    for payload in [json!(null), json!("x"), json!([1]), json!(3)] {
        assert_eq!(
            command(&fact(OPENED, "identity.user-usr_1", payload)),
            Err(Stop::Data)
        );
    }
    assert_eq!(
        command(&fact("identity.account.closed", "x", json!(1))),
        Ok(None)
    );
}

#[test]
fn a_window_that_does_not_parse_or_end_after_it_starts_throws() {
    let decide = |from: Value, until: Value| {
        command(&opened("identity.account-acc_1", from, until))
            .unwrap()
            .unwrap()
            .decide(&[], "usr_1")
            .map(|[window, _]| window.payload["effectiveUntil"].clone())
    };
    // No end is an open window.
    assert_eq!(decide(json!(FROM), json!(null)), Ok(json!(null)));
    for (from, until) in [
        (json!(null), json!(UNTIL)),
        (json!(""), json!(UNTIL)),
        (json!("infinity"), json!(UNTIL)),
        (json!(FROM), json!("infinity")),
        (json!(FROM), json!(FROM)),
        (json!(UNTIL), json!(FROM)),
        // Apart by less than a millisecond, which JavaScript drops.
        (
            json!("2026-07-01T00:00:00.0001Z"),
            json!("2026-07-01T00:00:00.0009Z"),
        ),
    ] {
        assert_eq!(decide(from, until), Err(Stop::Poison));
    }
    // Forms this port does not read as JavaScript would.
    for (from, until) in [
        (json!("2026-07-01"), json!(UNTIL)),
        (json!(5), json!(UNTIL)),
        (json!(FROM), json!([UNTIL])),
    ] {
        assert_eq!(decide(from, until), Err(Stop::Unported));
    }
    for payload in [
        json!({ "foundersWindowEndsAt": UNTIL }),
        json!({ "betaAccessStartedAt": FROM }),
    ] {
        let asked = command(&fact(OPENED, "identity.account-acc_1", payload))
            .unwrap()
            .unwrap();
        assert_eq!(asked.decide(&[], "usr_1"), Err(Stop::Poison));
    }
    assert_eq!(asked("acc_1").decide(&[], " \u{a0}"), Err(Stop::Poison));
}

#[test]
fn the_window_stream_refuses_another_active_document_it_overlaps() {
    let decide = |windows: &[Fact]| asked("acc_1").decide(windows, "usr_1").map(drop);
    let other = |status, from, until| recorded(json!("cag_2"), status, from, until);
    // Half-open: windows that only touch do not overlap.
    for passes in [
        other("inactive", json!(FROM), json!(UNTIL)),
        other("active", json!("2026-06-01T00:00:00Z"), json!(FROM)),
        other("active", json!(UNTIL), json!(null)),
        recorded(json!("cag_fnd_1"), "active", json!(FROM), json!(UNTIL)),
        // An inactive window is never parsed.
        other("inactive", json!(null), json!("x")),
    ] {
        assert_eq!(decide(&[passes]), Ok(()));
    }
    for refused in [
        other("active", json!(FROM), json!(UNTIL)),
        other("active", json!("2026-06-01T00:00:00Z"), json!(null)),
        other(
            "active",
            json!("2026-08-29T23:59:59.999Z"),
            json!("2027-01-01T00:00:00Z"),
        ),
        // A bound that does not parse refuses rather than evading the check.
        other("active", json!(null), json!(UNTIL)),
        other("active", json!("infinity"), json!(UNTIL)),
    ] {
        assert_eq!(decide(&[refused]), Err(Stop::Poison));
    }
    // Only a document's last record counts, in either direction.
    let on = || other("active", json!(FROM), json!(UNTIL));
    let off = || other("inactive", json!(FROM), json!(UNTIL));
    assert_eq!(decide(&[on(), off()]), Ok(()));
    assert_eq!(decide(&[off(), on()]), Err(Stop::Poison));
    // The incumbent folds every event of the stream, whatever its type.
    let mut untyped = on();
    untyped.kind = "commercial-terms.other".into();
    assert_eq!(decide(&[untyped]), Err(Stop::Poison));
    assert_eq!(
        decide(&[recorded(json!(2), "active", json!(FROM), json!(UNTIL))]),
        Err(Stop::Unported)
    );
    assert_eq!(
        decide(&[fact(WINDOW_RECORDED, "x", json!([]))]),
        Err(Stop::Poison)
    );
}

#[test]
fn an_agreement_is_created_once_its_document_has_an_id() {
    let event = |kind: &str, data: Value| fact(kind, "commercial-terms.agreement-cag_fnd_1", data);
    let document = |data| event(DOCUMENT_CREATED, data);
    let revised = || event("platform-policy.document.revised", json!({}));
    let old = |account: Value| {
        event(
            "commercial-terms.agreement.created",
            json!({ "agreementId": "cag_fnd_1", "accountId": account }),
        )
    };
    let old_revised = || event("commercial-terms.agreement.revised", json!({}));
    assert_eq!(created(&[]), Ok(false));
    assert_eq!(
        created(&[document(json!({ "documentId": "cag_fnd_1" })), revised()]),
        Ok(true)
    );
    // Only null reads as no document: a missing id is undefined.
    assert_eq!(created(&[document(json!({}))]), Ok(true));
    assert_eq!(
        created(&[document(json!({ "documentId": null }))]),
        Ok(false)
    );
    assert_eq!(created(&[revised()]), Ok(false));
    // The shapes from before the shared policy documents.
    assert_eq!(
        created(&[old(json!("acc_1")), old_revised(), old_revised(), revised()]),
        Ok(true)
    );
    for account in [json!("org_1"), json!(null), json!(1)] {
        assert_eq!(created(&[old(account)]), Err(Stop::Poison));
    }
    for history in [
        vec![old_revised()],
        vec![document(json!({ "documentId": "x" })), old_revised()],
        vec![event("commercial-terms.schedule.created", json!({}))],
    ] {
        assert_eq!(created(&history), Err(Stop::Unported));
    }
    assert_eq!(
        created(&[event("commercial-terms.agreement.archived", json!({}))]),
        Err(Stop::Poison)
    );
    // The store refuses the read before anything is folded.
    assert_eq!(
        created(&[old_revised(), event("x", json!(null))]),
        Err(Stop::Poison)
    );
}
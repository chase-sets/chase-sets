use super::*;
use sql::*;

const AT: &str = "2026-12-01T00:00:00.000Z";
const MANIFEST: &str = include_str!("../../../../../../context.json");
const CONTRACT: &str = include_str!("../../../../../../tests/worker-graph.contract.json");
const INDEX: &str = include_str!("../../../../../../index.ts");
const PROJECTION_TS: &str = include_str!("../../wallet-funding-source-projection.ts");
const RUNTIME: &str = include_str!("../../../../api/runtime.ts");
const DOMAIN: &str = include_str!("../../../../domain/domain.ts");
const FUNDING: &str =
    include_str!("../../../../../../../payments/features/wallet-funding/domain/domain.ts");
const OPERATION: &str = include_str!(
    "../../../../../../../payments/features/wallet-funding/domain/refund-operation.ts"
);

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "payments.wallet-funding-wfp_1".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn with(mut base: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        base[key] = value.clone();
    }
    base
}

/// A funding's fact, with every member any of the four has.
fn data() -> Value {
    json!({
        "fundingId": "wfp_1", "accountId": "acc_1", "requestedAmount": "10.00",
        "feeAmount": "0.89", "grossAmount": "10.89", "currencyCode": "usd",
        "processorPaymentReference": "pi_1", "occurredAt": AT, "refundId": "wfr_1",
        "refundAmount": "6.00", "reservationId": "prr_wfp_1_wfr_1",
        "processorRefundReference": "re_1", "factId": "fact_1", "failureReason": "declined",
        "failureBalanceTransactionReference": null, "disputeId": "dp_1", "lifecycle": "lost",
        "disputeAmount": "10.89", "disputeFeeAmount": "0.00",
    })
}

fn reported(kind: &str, extra: Value) -> Result<Option<Reported>, Stop> {
    Reported::arriving(&fact(kind, with(data(), extra)))
}

/// Whether the wallet is asked for something, or why not.
fn asked(kind: &str, extra: Value) -> Result<(), Stop> {
    reported(kind, extra)?.unwrap().command().map(drop)
}

#[test]
fn the_replay_matches_the_worker_graph_contract_and_the_context() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    let context: Value = serde_json::from_str(MANIFEST).unwrap();
    let named = |within: &Value, list: &str| -> Value {
        let entries = within[list].as_array().unwrap().iter();
        let own = |entry: &&Value| entry["projectionName"] == json!(PROJECTION);
        let found: Vec<_> = entries.filter(own).collect();
        assert_eq!(found.len(), 1, "{list}");
        found[0].clone()
    };
    assert!(REPLAY.valid());
    let s = named(&contract, "runners");
    assert_eq!(s["subscriptionName"], json!(REPLAY.subscription));
    assert_eq!(s["handlerKind"], json!("projection"));
    assert_eq!(s["sourceContextName"], json!(REPLAY.source));
    assert_eq!(s["targetContextName"], json!(REPLAY.target));
    assert_eq!(s["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(s["checkpointKey"], json!(REPLAY.checkpoint));
    assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
    let stride = json!(REPLAY.checkpoint_stride.get());
    assert_eq!(s["checkpointBatchSize"], stride);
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
    assert_eq!(s["eventTypes"], json!(REPLAY.event_types));
    assert_eq!(CHECKPOINT, format!("{PROJECTION}:{}:v1", REPLAY.source));
    assert_eq!(LEASE, format!("projection-group:settlement.{PROJECTION}"));
    let g = named(&context, "projectionGroups");
    assert_eq!(g["sideEffectOnly"], json!(true));
    assert_eq!(g["resetStrategy"], json!("replay-only"));
    assert_eq!(g["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(g["sourceContextNames"], json!([REPLAY.source]));
    assert!(g.get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let s = named(&context, "eventSubscriptions");
    assert_eq!(s["eventTypes"], json!(REPLAY.event_types));
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            INDEX,
            "        \"payments.settlement-wallet-funding-source-projection\": () =>",
            "        \"platform-operations.settlement-support-hold-lifecycle-projection\"",
            0x79cf_419c_bc89_560a,
        ),
        // What each command is given, and the order the kept facts are applied in.
        (
            PROJECTION_TS,
            "function eventContext(",
            "/** The hold reader as an option",
            0xa88a_ecbf_36d8_ec3f,
        ),
        (
            PROJECTION_TS,
            "    async beginApplying(eventId, now) {",
            "    async find(eventId) {",
            0x9996_1dbb_e030_b42e,
        ),
        (
            RUNTIME,
            "  async function commitPrepaidChange(",
            "  /**\n   * The debits an operator posted",
            0x6482_9b72_a9d2_4552,
        ),
        (
            RUNTIME,
            "  async function ensureWalletForPrepaid(",
            "  return {\n",
            0x4fcf_5e6b_fe9a_d6bc,
        ),
        (
            RUNTIME,
            "    async creditPrepaidFunding({",
            "    async reservePrepaidRefund({",
            0x7656_264e_9983_43d7,
        ),
        (
            RUNTIME,
            "    async commitPrepaidRefund({",
            "    async releasePrepaidRefund({",
            0x4c2f_2232_5e12_0d28,
        ),
        (
            RUNTIME,
            "    async creditPrepaidRefundFailure({",
            "    async settleOutsidePrepaidRefunds(",
            0x39c9_c3bd_cc4e_cffd,
        ),
        (
            RUNTIME,
            "    async recordPrepaidDisputeLost({",
            "    listOpenPrepaidItems:",
            0x71a7_e40e_9732_cf6b,
        ),
        (
            FUNDING,
            "export function refundSettlementHold(",
            "\n}\n",
            0x32d8_eee7_3a34_03e1,
        ),
        (
            OPERATION,
            "export function refundAttentionRefundId(",
            "\n}\n",
            0x92b6_bd37_9294_2e99,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let text = text.replace('\r', "");
            let start = text.find(from).unwrap();
            let end = start + text[start..].find(to).unwrap();
            let hash = text[start..end]
                .bytes()
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from}|{to} {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

/// The text between two marks, which is there once.
fn between<'a>(text: &'a str, from: &str, to: &str) -> &'a str {
    assert_eq!(text.matches(from).count(), 1, "{from}");
    let rest = text.split_once(from).unwrap().1;
    rest.split_once(to).unwrap().0
}

#[test]
fn every_statement_is_the_incumbent_text() {
    let text = PROJECTION_TS.replace('\r', "");
    let fact = between(&text, "const KEPT_FACT = `", "`;");
    let columns = between(&text, "const KEPT_FACT_ACTION_COLUMNS =\n  \"", "\";");
    let store = text
        .replace("${KEPT_FACT}", fact)
        .replace("${KEPT_FACT_ACTION_COLUMNS}", columns);
    for sql in [
        KEEP,
        WAITING,
        DUE,
        WAITS,
        FAILED,
        HELD_FUNDINGS,
        BEGIN,
        HOLD,
        REMOVE,
    ] {
        assert_eq!(store.matches(&format!("`{sql}`,\n")).count(), 1, "{sql}");
    }
    assert_eq!(store.matches(&format!("\"{HELD}\",\n")).count(), 1);
}

#[test]
fn every_word_and_number_is_the_incumbents() {
    let text = PROJECTION_TS.replace('\r', "");
    for (name, value) in [
        ("KEPT_FACT_HOLD_REASON", UNRESERVED),
        ("REFUND_FAILURE_CONTRADICTED_HOLD_REASON", CONTRADICTED),
        ("KEPT_FACT_OPERATOR_HOLD_REASON", SET_ASIDE),
    ] {
        let written = format!("export const {name} = \"{value}\";");
        assert_eq!(text.matches(&written).count(), 1, "{name}");
    }
    for said in [APPLIED_AFTER, UNCHECKED, UNASKED, MOVING] {
        assert_eq!(text.matches(&format!("\"{said}\"")).count(), 1, "{said}");
    }
    let number = |name: &str| -> u64 {
        let product = between(&text, &format!("const {name} = "), ";");
        product
            .split(" * ")
            .map(|part| part.parse::<u64>().unwrap())
            .product()
    };
    for (name, value) in [
        ("KEPT_FACT_APPLYING_SECONDS", APPLYING_SECONDS),
        ("KEPT_FACT_FIRST_RETRY_SECONDS", FIRST_RETRY_SECONDS),
        ("KEPT_FACT_LONGEST_RETRY_SECONDS", LONGEST_RETRY_SECONDS),
        ("KEPT_ACCOUNTS_PER_ARRIVAL", ACCOUNTS_PER_ARRIVAL),
    ] {
        assert_eq!(number(name).to_string(), value, "{name}");
    }
    // Nothing a command says is cut where the incumbent cuts it.
    let longest = number("KEPT_FACT_FAILURE_REASON_LENGTH") as usize;
    for said in [UNCHECKED, UNASKED, UNREADABLE, UNSETTLED, MOVING] {
        assert!(said.len() <= longest);
    }
    let domain = DOMAIN.replace('\r', "");
    for kind in EVENT_TYPES {
        let own = reported(kind, json!({})).unwrap().unwrap();
        let said = own.command().unwrap().refused();
        assert_eq!(domain.matches(&format!("\"{said}\"")).count(), 1, "{kind}");
        assert!(said.len() <= longest);
    }
}

#[test]
fn a_dispute_moves_money_only_once_it_is_lost() {
    for lifecycle in [json!("opened"), json!("won"), Value::Null, json!(1)] {
        let own = reported(DISPUTE_RECORDED, json!({ "lifecycle": lifecycle }));
        assert_eq!(own, Ok(None));
    }
    assert!(matches!(reported(DISPUTE_RECORDED, json!({})), Ok(Some(_))));
    assert_eq!(reported(payments::QUOTED, json!({})), Ok(None));
    let listed = fact(CAPTURED, json!([]));
    assert_eq!(Reported::arriving(&listed), Err(Stop::Data));
}

#[test]
fn each_fact_becomes_its_command() {
    let own = |kind| reported(kind, json!({})).unwrap().unwrap();
    let captured = own(CAPTURED);
    let funding = Funding {
        id: "wfp_1",
        requested: 1000,
        fee: 89,
        gross: 1089,
    };
    assert_eq!(captured.command(), Ok(Command::Credit(funding)));
    assert_eq!(captured.at(), Some(&json!(AT)));
    let report = Report {
        refund: Refund {
            funding: "wfp_1",
            refund: "wfr_1",
            cents: 600,
        },
        reservation: "prr_wfp_1_wfr_1",
        reference: "re_1",
        fact: "fact_1",
    };
    assert_eq!(own(REFUNDED).command(), Ok(Command::Commit(report)));
    let failure = Failure {
        reason: Some("declined"),
        transaction: None,
    };
    let failed = own(REFUND_FAILED);
    assert_eq!(failed.command(), Ok(Command::Return(report, failure)));
    let lost = Lost {
        id: "dp_1",
        funding: "wfp_1",
        cents: 1089,
        fee: 0,
    };
    assert_eq!(own(DISPUTE_RECORDED).command(), Ok(Command::Lose(lost)));
    // Only a failed refund is asked about before it is applied.
    assert_eq!(failed.failed_refund(), Ok(Some("wfr_1")));
    for kind in [CAPTURED, REFUNDED, DISPUTE_RECORDED] {
        assert_eq!(own(kind).failed_refund(), Ok(None));
    }
}

#[test]
fn a_fact_in_another_form_stalls_the_group() {
    for (kind, member, bad) in [
        (CAPTURED, "accountId", json!(null)),
        (CAPTURED, "accountId", json!("")),
        (CAPTURED, "fundingId", json!(7)),
        (CAPTURED, "fundingId", json!(" wfp_1")),
        (CAPTURED, "currencyCode", json!("USD")),
        (CAPTURED, "currencyCode", json!("eur")),
        (CAPTURED, "occurredAt", json!("yesterday")),
        (CAPTURED, "occurredAt", json!(null)),
        (CAPTURED, "requestedAmount", json!("0.00")),
        (CAPTURED, "requestedAmount", json!("10")),
        (CAPTURED, "requestedAmount", json!(10)),
        (CAPTURED, "requestedAmount", json!("-1.00")),
        (CAPTURED, "grossAmount", json!("0.00")),
        (CAPTURED, "feeAmount", json!("0.891")),
        (REFUNDED, "refundAmount", json!("0.00")),
        (REFUNDED, "reservationId", json!(null)),
        (REFUNDED, "refundId", json!("")),
        (REFUNDED, "factId", json!(" ")),
        (REFUNDED, "processorRefundReference", json!(null)),
        (REFUND_FAILED, "failureReason", json!(1)),
        (DISPUTE_RECORDED, "disputeId", json!(null)),
        (DISPUTE_RECORDED, "disputeAmount", json!("ten")),
    ] {
        let found = asked(kind, json!({ member: bad.clone() }));
        assert_eq!(found, Err(Stop::Data), "{member} {bad}");
    }
    // A lost dispute can have cost nothing, and a funding can have had no fee.
    let free = json!({ "feeAmount": "0.00", "disputeAmount": "0.00" });
    assert_eq!(asked(CAPTURED, free.clone()), Ok(()));
    assert_eq!(asked(DISPUTE_RECORDED, free), Ok(()));
}

#[test]
fn a_kept_fact_reads_back_as_it_came() {
    let own = reported(REFUNDED, json!({})).unwrap().unwrap();
    let context = json!({ "tenantId": "tnt_1" });
    let kept = json!({
        "eventId": "evt_1", "eventType": REFUNDED, "accountId": "acc_1",
        "fundingId": "wfp_1", "data": data(), "context": context,
    });
    assert_eq!(Reported::kept(&kept), Ok((own, &context)));
    for member in [
        "eventId",
        "eventType",
        "accountId",
        "fundingId",
        "data",
        "context",
    ] {
        let mut short = kept.clone();
        short.as_object_mut().unwrap().remove(member);
        assert_eq!(Reported::kept(&short), Err(Stop::Data), "{member}");
    }
    // A row that says another account than its fact is one nobody kept.
    let moved = with(kept, json!({ "accountId": "acc_2" }));
    let (moved, _) = Reported::kept(&moved).unwrap();
    assert_eq!(moved.command(), Err(Stop::Data));
}

fn operation(status: &str, success: Value) -> Fact {
    let data = json!({
        "refundId": "wfr_1", "status": status, "exception": null, "unverifiedSuccess": success,
    });
    fact(payments::REFUND_OPERATION_RECORDED, data)
}

fn attention(reason: &str, refund: &str) -> Fact {
    let about = json!({ "refundId": refund, "status": "succeeded" });
    let data = json!({ "reason": reason, "observation": about, "reservation": about });
    fact(payments::REFUND_ATTENTION_RECORDED, data)
}

#[test]
fn a_failed_refund_waits_while_a_report_that_it_was_paid_stands() {
    let success = json!({ "evidenceId": "evt_paid", "at": AT });
    let conflict = "refund_terminal_outcome_conflict";
    let open = || operation("failure-awaiting-credit", success.clone());
    let closed = || operation("failure-awaiting-credit", Value::Null);
    let cases = [
        (vec![], None),
        (vec![closed()], None),
        (vec![open()], Some(Standing::Unverified)),
        (vec![open(), closed()], None),
        (
            vec![open(), attention(conflict, "wfr_1")],
            Some(Standing::Contradicted),
        ),
        // It stays on record when the open question is closed.
        (
            vec![open(), attention(conflict, "wfr_1"), closed()],
            Some(Standing::Contradicted),
        ),
        (vec![closed(), attention(conflict, "wfr_2")], None),
        (
            vec![closed(), attention("reservation-after-refusal", "wfr_1")],
            None,
        ),
    ];
    for (case, (history, found)) in cases.into_iter().enumerate() {
        assert_eq!(standing(&history, "wfr_1"), Ok(found), "{case}");
    }
    let listed = fact(payments::QUOTED, json!([]));
    assert_eq!(standing(&[listed], "wfr_1"), Err(Stop::Data));
    let stream = "payments.wallet-funding-wfp_1";
    assert_eq!(funding_stream("wfp_1"), stream);
}

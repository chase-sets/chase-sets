use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "payments.wallet-funding-wfp_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn quote() -> Value {
    json!({
        "fundingId": "wfp_1",
        "accountId": "acc_1",
        "requestedAmount": "20.00",
        "feeAmount": "0.88",
        "grossAmount": "20.88",
        "currencyCode": "usd",
        "quoteFingerprint": "fp",
        "quotedAt": AT,
        "savedInstrumentId": null,
    })
}

fn object(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        other => panic!("{other}"),
    }
}

/// The state after folding each fact over the initial state.
fn fold(facts: &[(&str, Value)]) -> Result<Map<String, Value>, Stop> {
    let mut state = initial_state();
    for (kind, data) in facts {
        state = evolve(state, kind, &object(data.clone()))?;
    }
    Ok(state)
}

fn quoted() -> Map<String, Value> {
    fold(&[(QUOTED, quote())]).unwrap()
}

fn after(state: Map<String, Value>, kind: &str, data: Value) -> Result<Map<String, Value>, Stop> {
    evolve(state, kind, &object(data))
}

fn with(mut state: Map<String, Value>, extra: Value) -> Map<String, Value> {
    state.extend(object(extra));
    state
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:payments:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:payments.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Payments' worker graph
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

/// Payments declares a truncating group over the one table with no revision;
/// its handler set is the wallet funding runtime's own, over the
/// projection-aware pool.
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
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(false));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "payments-wallet-funding-projection",
        handlers: buildWalletFundingProjectionHandlers(deps.pool),
      }),"#
    ));
}

/// The handler, the fold and every helper it calls are the incumbent text
/// this crate ports, so a change to any of them fails until the port is
/// revisited.
#[test]
fn the_fold_is_the_incumbent_text() {
    let pinned: [(&str, &[&str]); 6] = [
        (
            include_str!("../../projection.ts"),
            &[
                r##"export function buildWalletFundingProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {
  const project = async (event: TransportEvent) => {
    const fundingId = event.streamId.slice("payments.wallet-funding-".length);
    const existing = await db.query<{ state: WalletFundingState; last_stream_version: number }>(
      "SELECT state, last_stream_version FROM payments_wallet_funding_pages WHERE funding_id = $1",
      [fundingId],
    );
    const row = existing.rows[0];
    if (row && Number(row.last_stream_version) >= event.streamVersion) return;
    const state = evolveWalletFunding(
      row?.state ?? initialWalletFundingState,
      createPassthroughDomainEventCodec<WalletFundingEvent>().decode({ eventType: event.type, payload: event.data }),
    );
    if (!state.quote || !state.status) throw new Error("funding_projection_missing_quote");
    await db.query(
      `INSERT INTO payments_wallet_funding_pages (funding_id, account_id, processor_payment_reference, status, state, last_stream_version)
      VALUES ($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT (funding_id) DO UPDATE SET
      processor_payment_reference = EXCLUDED.processor_payment_reference, status = EXCLUDED.status,
      state = EXCLUDED.state, last_stream_version = EXCLUDED.last_stream_version, updated_at = now()
      WHERE payments_wallet_funding_pages.last_stream_version < EXCLUDED.last_stream_version`,
      [
        fundingId,
        state.quote.accountId,
        state.processorPaymentReference,
        state.status,
        JSON.stringify(state),
        event.streamVersion,
      ],
    );
  };
  return Object.fromEntries(walletFundingEventTypes.map((type) => [type, project]));
}
"##,
            ],
        ),
        (
            include_str!("../../../domain/domain.ts"),
            &[
                r##"import {
  addMoney,
  compareMoney,
  normalizeMoneyAmount,
  PaymentsDomainError,
  subtractMoney,
} from "../../../support/runtime-support/common";
"##,
                r##"  normalizeRefundOperation,
  refundAttentionKey,
  refundAttentionRefundId,
  refundObservationConflict,
  refusedCreationCover,
  type WalletFundingListedRefund,
  type WalletFundingRefundAttention,
  type WalletFundingRefundOperation,
  type WalletFundingRefundObservation,
  type WalletFundingRefundRejection,
} from "./refund-operation";
"##,
                r##"export const initialWalletFundingState: WalletFundingState = {
  quote: null,
  status: null,
  processorPaymentReference: null,
  processorRedirectUrl: null,
  submissionClaimed: false,
  capturedAt: null,
  refundedAmount: "0.00",
  refunds: {},
  refundAttention: [],
  disputes: {},
  fraudWarningIds: [],
};
"##,
                r##"function capturedStatus(state: WalletFundingState): WalletFundingStatus {
  return state.refundedAmount === state.quote?.requestedAmount
    ? "refunded"
    : state.refundedAmount === "0.00"
      ? "captured"
      : "partially-refunded";
}
"##,
                r##"export function evolveWalletFunding(state: WalletFundingState, event: WalletFundingEvent): WalletFundingState {
  switch (event.type) {
    case "payments.wallet-funding-quoted":
      return { ...state, quote: event.data, status: "quoted" };
    case "payments.wallet-funding-submission-claimed":
      return { ...state, submissionClaimed: true };
    case "payments.wallet-funding-created":
      return { ...state, ...event.data, status: state.status === "quoted" ? "pending-confirmation" : state.status };
    case "payments.wallet-funding-authorized":
      if (state.bankFailure) {
        const { bankFailure: _reason, bankFailedAt: _at, ...retry } = state;
        return { ...retry, status: "authorized" };
      }
      return { ...state, status: "authorized" };
    case "payments.wallet-funding-captured":
      return {
        ...state,
        capturedAt: event.data.occurredAt,
        status: Object.values(state.disputes).some((s) => s !== "won") ? "disputed" : capturedStatus(state),
      };
    case "payments.wallet-funding-failed":
      if (
        state.quote?.paymentMethodCategory === "bank-account" &&
        (event.data.reason === "insufficient-funds" ||
          event.data.reason === "account-unavailable" ||
          event.data.reason === "debit-refused")
      )
        return { ...state, status: "failed", bankFailure: event.data.reason, bankFailedAt: event.data.occurredAt };
      return { ...state, status: "failed" };
    case "payments.wallet-funding-cancelled":
      return { ...state, status: "cancelled" };
    case "payments.wallet-funding-refund-operation-recorded":
      return { ...state, refunds: { ...state.refunds, [event.data.refundId]: normalizeRefundOperation(event.data) } };
    case "payments.wallet-funding-refund-attention-recorded": {
      const entries = state.refundAttention ?? [];
      const at = entries.findIndex((entry) => refundAttentionKey(entry) === refundAttentionKey(event.data));
      if (at < 0) return { ...state, refundAttention: [...entries, event.data] };
      // The same matter again is not news. An operator's acknowledgement of it is kept, once, in place.
      const acknowledgement = event.data.acknowledgement;
      return acknowledgement && !entries[at]!.acknowledgement
        ? {
            ...state,
            refundAttention: entries.map((entry, index) => (index === at ? { ...entry, acknowledgement } : entry)),
          }
        : state;
    }
    case "payments.wallet-funding-refunded": {
      const next = { ...state, refundedAmount: addMoney(state.refundedAmount, event.data.refundAmount) };
      return { ...next, status: state.status === "disputed" ? "disputed" : capturedStatus(next) };
    }
    case "payments.wallet-funding-refund-failed": {
      // The refund did not reach the card, so it no longer counts as refunded.
      const next = { ...state, refundedAmount: subtractMoney(state.refundedAmount, event.data.refundAmount) };
      return { ...next, status: state.status === "disputed" ? "disputed" : capturedStatus(next) };
    }
    case "payments.wallet-funding-dispute-recorded": {
      const next = { ...state, disputes: { ...state.disputes, [event.data.disputeId]: event.data.lifecycle } };
      return {
        ...next,
        status: Object.values(next.disputes).some((s) => s !== "won") ? "disputed" : capturedStatus(next),
      };
    }
    case "payments.wallet-funding-fraud-warning-recorded":
      return { ...state, fraudWarningIds: [...state.fraudWarningIds, event.data.warningId] };
  }
}
"##,
            ],
        ),
        (
            include_str!("../../../domain/refund-operation.ts"),
            &[
                r##"export function refundAttentionKey(attention: WalletFundingRefundAttention): string {
  if (attention.reason === "reservation-after-refusal") {
    const r = attention.reservation;
    return JSON.stringify([
      attention.reason,
      r.accountId,
      r.fundingId,
      r.refundId,
      r.currencyCode,
      r.amount,
      r.reservationId,
    ]);
  }
  const o = attention.observation;
  return JSON.stringify([attention.reason, o.refundId, o.processorRefundReference, o.amount, o.currencyCode, o.status]);
}
"##,
                r##"export function normalizeRefundOperation(operation: WalletFundingRefundOperation): WalletFundingRefundOperation {
  return operation.status === "intent" && operation.exception === "authority-refused"
    ? { ...operation, status: "refused" }
    : operation;
}
"##,
            ],
        ),
        (
            include_str!("../../../../../support/runtime-support/common.ts"),
            &[
                r##"export function addMoney(left: string, right: string) {
  return addMoneyAmounts(left, right);
}
"##,
                r##"export function subtractMoney(left: string, right: string) {
  return subtractMoneyAmounts(left, right);
}
"##,
                r##"  addMoneyAmounts,
  compareMoneyAmounts,
  centsToMoneyAmount,
  moneyToCents,
  subtractMoneyAmounts,
  tryMoneyToCents,
} from "@chase-sets/primitives/money";"##,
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
                r##"export function centsToMoneyAmount(cents: number | bigint): MoneyAmount {
  const value = toIntegerBigInt(cents, "Money cents");
  if (value < 0n || value > MONEY_AMOUNT_MAX_CENTS) {
    throw new Error(`Money cents must be between 0 and ${MONEY_AMOUNT_MAX_CENTS}.`);
  }
  return formatCents(value) as MoneyAmount;
}
"##,
                r##"export function addMoneyAmounts(left: string, right: string): MoneyAmount {
  return centsToMoneyAmount(moneyToCents(left) + moneyToCents(right));
}
"##,
                r##"const SIGNED_MONEY_DECIMAL_PATTERN = /^-?\d+(?:\.\d{1,2})?$/;
"##,
                r##"export function trySignedMoneyToCents(value: string): bigint | null {
  return parseMoneyCents(value, { allowNegative: true });
}
"##,
                r##"export function signedMoneyToCents(value: string): bigint {
  const cents = trySignedMoneyToCents(value);
  if (cents === null) {
    throw new Error(`Money amount must be a signed decimal at or below ${MONEY_AMOUNT_MAX}.`);
  }
  return cents;
}
"##,
                r##"export function centsToSignedMoneyAmount(cents: number | bigint): SignedMoneyAmount {
  const value = toIntegerBigInt(cents, "Money cents");
  if (value < -MONEY_AMOUNT_MAX_CENTS || value > MONEY_AMOUNT_MAX_CENTS) {
    throw new Error(`Money cents must be between -${MONEY_AMOUNT_MAX_CENTS} and ${MONEY_AMOUNT_MAX_CENTS}.`);
  }
  return formatCents(value) as SignedMoneyAmount;
}
"##,
                r##"export function subtractMoneyAmounts(left: string, right: string): SignedMoneyAmount {
  return centsToSignedMoneyAmount(signedMoneyToCents(left) - signedMoneyToCents(right));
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
        (
            include_str!("../../../../../../../contracts/event-core/codec.ts"),
            &[
                r##"export function createPassthroughDomainEventCodec<Event extends DomainEvent>(): DomainEventCodec<Event> {
  return {
    encode: (event) => ({
      eventType: event.type,
      payload: event.data,
    }),
    decode: (storedEvent) =>
      ({
        type: storedEvent.eventType,
        data: storedEvent.payload,
      }) as Event,
  };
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
    let projection = include_str!("../../projection.ts");
    assert!(projection.contains(&format!("\"{READ_SQL}\"")));
    assert!(projection.contains(&format!("`{WRITE_SQL}`")));
    assert!(projection.contains(&format!(
        "event.streamId.slice(\"{FUNDING_STREAM}\".length)"
    )));
    for kind in EVENT_TYPES {
        assert!(projection.contains(&format!("  \"{kind}\",\n")), "{kind}");
    }
    assert_eq!(
        Value::Object(initial_state()),
        json!({
            "quote": null, "status": null, "processorPaymentReference": null,
            "processorRedirectUrl": null, "submissionClaimed": false, "capturedAt": null,
            "refundedAmount": "0.00", "refunds": {}, "refundAttention": [], "disputes": {},
            "fraudWarningIds": [],
        })
    );
}

/// The upsert for a quoted funding: its id from the stream, the quote's
/// account, no reference, the status and the state as JSON text.
#[test]
fn a_quote_upserts_the_page() {
    let statement = plan(&fact(QUOTED, quote()), None).unwrap().unwrap();
    assert_eq!(statement.sql, WRITE_SQL);
    assert_eq!(statement.values[0].as_deref(), Some("wfp_1"));
    assert_eq!(statement.values[1].as_deref(), Some("acc_1"));
    assert_eq!(statement.values[2], None);
    assert_eq!(statement.values[3].as_deref(), Some("quoted"));
    let state: Value = serde_json::from_str(statement.values[4].as_deref().unwrap()).unwrap();
    assert_eq!(state, Value::Object(quoted()));
    assert_eq!(state["quote"], quote());
    assert_eq!(statement.values[5].as_deref(), Some("4"));
}

/// The version guard passes over a fact at or behind the stored page, before
/// the fold, so a fact that would throw is not reached.
#[test]
fn the_version_guard_passes_over_older_facts() {
    for version in [4, 5] {
        let page = Page {
            state: Value::Object(quoted()),
            version,
        };
        assert_eq!(plan(&fact(REFUNDED, json!({})), Some(page)), Ok(None));
    }
    let page = Page {
        state: Value::Object(quoted()),
        version: 3,
    };
    assert_eq!(
        plan(&fact(REFUNDED, json!({})), Some(page)),
        Err(Stop::Poison)
    );
    // A stored null state folds from the initial state.
    let page = Page {
        state: Value::Null,
        version: 1,
    };
    assert!(plan(&fact(QUOTED, quote()), Some(page)).unwrap().is_some());
    let page = Page {
        state: json!([]),
        version: 1,
    };
    assert_eq!(
        plan(&fact(QUOTED, quote()), Some(page)),
        Err(Stop::Shape("state"))
    );
}

#[test]
fn other_rows_are_skipped_or_stall() {
    assert_eq!(
        plan(&fact("payments.wallet-funding-viewed", json!(1)), None),
        Ok(None)
    );
    assert_eq!(plan(&fact(QUOTED, json!([quote()])), None), Err(Stop::Data));
    let mut short = fact(QUOTED, quote());
    short.stream = "payments.x".into();
    assert_eq!(
        plan(&short, None).unwrap().unwrap().values[0].as_deref(),
        Some("")
    );
    let mut split = fact(QUOTED, quote());
    split.stream = format!("payments.wallet-funding{}x", '\u{1F0CF}');
    assert_eq!(plan(&split, None), Err(Stop::Shape("streamId")));
    split.stream = format!("payments.wallet-funding-{}", '\u{1F0CF}');
    assert_eq!(
        plan(&split, None).unwrap().unwrap().values[0].as_deref(),
        Some("\u{1F0CF}")
    );
}

/// A state with no quote or status throws, and so does a fold that throws.
#[test]
fn a_state_without_quote_or_status_quarantines() {
    for (kind, data) in [
        (CREATED, json!({ "processorPaymentReference": "pi_1" })),
        (AUTHORIZED, json!({})),
        (SUBMISSION_CLAIMED, json!({ "at": AT })),
    ] {
        assert_eq!(plan(&fact(kind, data), None), Err(Stop::Poison));
    }
    for quote in [json!(0), json!(""), json!(false), json!(null)] {
        let page = Page {
            state: Value::Object(with(quoted(), json!({ "quote": quote }))),
            version: 1,
        };
        assert_eq!(
            plan(&fact(AUTHORIZED, json!({})), Some(page)),
            Err(Stop::Poison)
        );
    }
    // A truthy primitive quote has no account: NULL, which PostgreSQL rejects.
    let page = Page {
        state: Value::Object(with(quoted(), json!({ "quote": 5 }))),
        version: 1,
    };
    assert_eq!(
        plan(&fact(AUTHORIZED, json!({})), Some(page))
            .unwrap()
            .unwrap()
            .values[1],
        None
    );
}

#[test]
fn the_binds_are_node_postgres_values() {
    let state = |extra: Value| Page {
        state: Value::Object(with(quoted(), extra)),
        version: 1,
    };
    let values = |extra| {
        plan(&fact(AUTHORIZED, json!({})), Some(state(extra)))
            .unwrap()
            .unwrap()
            .values
    };
    assert_eq!(
        values(json!({ "processorPaymentReference": 1.50 }))[2].as_deref(),
        Some("1.5")
    );
    assert_eq!(
        values(json!({ "processorPaymentReference": true }))[2].as_deref(),
        Some("true")
    );
    assert_eq!(
        values(json!({ "quote": { "accountId": 12345678901234567890u64 } }))[1].as_deref(),
        Some("12345678901234567000")
    );
    for (extra, stop) in [
        (
            json!({ "processorPaymentReference": ["pi"] }),
            Stop::ArrayBind("processorPaymentReference"),
        ),
        (
            json!({ "processorPaymentReference": { "id": "pi" } }),
            Stop::ObjectBind("processorPaymentReference"),
        ),
        (
            json!({ "quote": { "accountId": [1] } }),
            Stop::ArrayBind("accountId"),
        ),
    ] {
        assert_eq!(
            plan(&fact(AUTHORIZED, json!({})), Some(state(extra))),
            Err(stop)
        );
    }
    // The state is JSON.stringify's: numbers as doubles.
    let statement = plan(&fact(CREATED, json!({ "processorPaymentReference": "pi_1", "n": 1.0, "big": 12345678901234567890u64 })), Some(state(json!({})))).unwrap().unwrap();
    let text = statement.values[4].as_deref().unwrap();
    assert!(
        text.contains("\"n\":1,") || text.contains("\"n\":1}"),
        "{text}"
    );
    assert!(text.contains("12345678901234567000"), "{text}");
}

#[test]
fn the_lifecycle_folds_as_the_incumbent() {
    let created = after(
        quoted(),
        CREATED,
        json!({ "processorPaymentReference": "pi_1", "processorRedirectUrl": null }),
    )
    .unwrap();
    assert_eq!(created["status"], json!("pending-confirmation"));
    assert_eq!(created["processorPaymentReference"], json!("pi_1"));
    // A creation after another status keeps it; with no status, none.
    let failed = after(quoted(), FAILED, json!({})).unwrap();
    assert_eq!(
        after(failed, CREATED, json!({ "status": "x" })).unwrap()["status"],
        json!("failed")
    );
    let mut bare = quoted();
    bare.remove("status");
    assert!(
        !after(bare, CREATED, json!({ "status": "x" }))
            .unwrap()
            .contains_key("status")
    );
    // The creation spreads every member over the state.
    let spread = after(quoted(), CREATED, json!({ "quote": null, "extra": [1] })).unwrap();
    assert_eq!(spread["quote"], Value::Null);
    assert_eq!(spread["extra"], json!([1]));
    let claimed = after(created, SUBMISSION_CLAIMED, json!({ "at": AT })).unwrap();
    assert_eq!(claimed["submissionClaimed"], json!(true));
    let authorized = after(claimed, AUTHORIZED, json!({})).unwrap();
    assert_eq!(authorized["status"], json!("authorized"));
    let captured = after(authorized, CAPTURED, json!({ "occurredAt": AT })).unwrap();
    assert_eq!(captured["status"], json!("captured"));
    assert_eq!(captured["capturedAt"], json!(AT));
    // An undefined occurredAt drops the member.
    assert!(
        !after(quoted(), CAPTURED, json!({}))
            .unwrap()
            .contains_key("capturedAt")
    );
    assert_eq!(
        after(quoted(), CANCELLED, json!({})).unwrap()["status"],
        json!("cancelled")
    );
}

#[test]
fn a_debit_keeps_why_the_bank_refused_it_until_it_is_tried_again() {
    let of = |method: Value| with(object(quote()), json!({ "paymentMethodCategory": method }));
    let debit = fold(&[(QUOTED, Value::Object(of("bank-account".into())))]).unwrap();
    for reason in BANK_FAILURES {
        let refused = json!({ "reason": reason, "occurredAt": AT });
        let failed = after(debit.clone(), FAILED, refused.clone()).unwrap();
        assert_eq!(failed["status"], "failed");
        assert_eq!(failed["bankFailure"], reason);
        assert_eq!(failed["bankFailedAt"], AT);
        let cancelled = after(failed.clone(), CANCELLED, json!({})).unwrap();
        assert_eq!(cancelled["status"], "cancelled");
        assert_eq!(cancelled["bankFailure"], reason);
        let again = after(failed, AUTHORIZED, json!({})).unwrap();
        assert_eq!(
            again,
            with(debit.clone(), json!({ "status": "authorized" }))
        );
        // Nothing is kept of a card, which a quote without a method is for too.
        for card in [
            quoted(),
            fold(&[(QUOTED, Value::Object(of("card".into())))]).unwrap(),
        ] {
            let failed = after(card, FAILED, refused.clone()).unwrap();
            assert!(!failed.contains_key("bankFailure") && !failed.contains_key("bankFailedAt"));
        }
    }
    for other in [
        json!("stale_pending"),
        json!("insufficient_funds"),
        json!(null),
        json!(["debit-refused"]),
    ] {
        let failed = after(
            debit.clone(),
            FAILED,
            json!({ "reason": other, "occurredAt": AT }),
        );
        assert_eq!(
            failed.unwrap(),
            with(debit.clone(), json!({ "status": "failed" }))
        );
    }
}

#[test]
fn refunds_and_disputes_set_the_captured_status() {
    let captured = fold(&[(QUOTED, quote()), (CAPTURED, json!({ "occurredAt": AT }))]).unwrap();
    let partial = after(
        captured.clone(),
        REFUNDED,
        json!({ "refundAmount": " 5.5 " }),
    )
    .unwrap();
    assert_eq!(partial["refundedAmount"], json!("5.50"));
    assert_eq!(partial["status"], json!("partially-refunded"));
    let full = after(partial, REFUNDED, json!({ "refundAmount": "14.50" })).unwrap();
    assert_eq!(full["refundedAmount"], json!("20.00"));
    assert_eq!(full["status"], json!("refunded"));
    // A number requestedAmount never equals the rendered string.
    let numeric = with(
        captured.clone(),
        json!({ "quote": { "requestedAmount": 20 } }),
    );
    assert_eq!(
        after(numeric, REFUNDED, json!({ "refundAmount": "20" })).unwrap()["status"],
        json!("partially-refunded")
    );
    // Refunds of a disputed funding keep it disputed.
    let opened = after(
        captured.clone(),
        DISPUTE_RECORDED,
        json!({ "disputeId": "dp_1", "lifecycle": "opened" }),
    )
    .unwrap();
    assert_eq!(opened["status"], json!("disputed"));
    let refunded = after(opened.clone(), REFUNDED, json!({ "refundAmount": "1.00" })).unwrap();
    assert_eq!(refunded["status"], json!("disputed"));
    let won = after(
        opened,
        DISPUTE_RECORDED,
        json!({ "disputeId": "dp_1", "lifecycle": "won" }),
    )
    .unwrap();
    assert_eq!(won["status"], json!("captured"));
    assert_eq!(won["disputes"], json!({ "dp_1": "won" }));
    // A capture after an open dispute is disputed.
    let early = fold(&[
        (QUOTED, quote()),
        (
            DISPUTE_RECORDED,
            json!({ "disputeId": "dp_2", "lifecycle": "lost" }),
        ),
        (CAPTURED, json!({ "occurredAt": AT })),
    ])
    .unwrap();
    assert_eq!(early["status"], json!("disputed"));
    // An undefined lifecycle counts as not won and drops the member.
    let undefined = after(
        won.clone(),
        DISPUTE_RECORDED,
        json!({ "disputeId": "dp_1" }),
    )
    .unwrap();
    assert_eq!(undefined["status"], json!("disputed"));
    assert_eq!(undefined["disputes"], json!({}));
    // Numeric, null and missing dispute ids are their property keys.
    let keyed = fold(&[
        (QUOTED, quote()),
        (
            DISPUTE_RECORDED,
            json!({ "disputeId": 1.0, "lifecycle": "won" }),
        ),
        (DISPUTE_RECORDED, json!({ "lifecycle": "won" })),
        (
            DISPUTE_RECORDED,
            json!({ "disputeId": null, "lifecycle": "won" }),
        ),
    ])
    .unwrap();
    assert_eq!(
        keyed["disputes"],
        json!({ "1": "won", "undefined": "won", "null": "won" })
    );
    assert_eq!(keyed["status"], json!("captured"));
}

/// A refund that failed after it was paid is taken off again.
#[test]
fn a_failed_refund_no_longer_counts() {
    let refund = |amount: &str| json!({ "refundAmount": amount });
    let captured = fold(&[(QUOTED, quote()), (CAPTURED, json!({ "occurredAt": AT }))]).unwrap();
    let full = after(captured.clone(), REFUNDED, refund("20.00")).unwrap();
    for (failed, left, status) in [
        (" 5.5 ", "14.50", "partially-refunded"),
        ("20", "0.00", "captured"),
        // The difference is signed, as the incumbent's is.
        ("20.01", "-0.01", "partially-refunded"),
        ("-1.00", "21.00", "partially-refunded"),
    ] {
        let state = after(full.clone(), REFUND_FAILED, refund(failed)).unwrap();
        assert_eq!(state["refundedAmount"], json!(left));
        assert_eq!(state["status"], json!(status));
    }
    // A disputed funding stays disputed.
    let lost = json!({ "disputeId": "dp_1", "lifecycle": "lost" });
    let disputed = after(full.clone(), DISPUTE_RECORDED, lost).unwrap();
    let state = after(disputed, REFUND_FAILED, refund("20.00")).unwrap();
    assert_eq!(state["refundedAmount"], json!("0.00"));
    assert_eq!(state["status"], json!("disputed"));
    // Nothing is added to an amount below zero.
    let below = after(captured.clone(), REFUND_FAILED, refund("1.00")).unwrap();
    assert_eq!(below["refundedAmount"], json!("-1.00"));
    assert_eq!(after(below, REFUNDED, refund("1.00")), Err(Stop::Poison));
    let least = with(captured, json!({ "refundedAmount": "-9999999999.99" }));
    let same = after(least.clone(), REFUND_FAILED, refund("-0")).unwrap();
    assert_eq!(same["refundedAmount"], json!("-9999999999.99"));
    for (state, amount) in [
        (least, json!("0.01")),
        (full.clone(), json!("--1.00")),
        (full.clone(), json!("- 1.00")),
        (full.clone(), json!("5.")),
        (full.clone(), json!(5)),
        (full, json!(null)),
    ] {
        let failed = json!({ "refundAmount": amount });
        assert_eq!(after(state, REFUND_FAILED, failed), Err(Stop::Poison));
    }
}

/// An operator's acknowledgement joins the matter it is about, once.
#[test]
fn an_acknowledgement_is_kept_once_in_place() {
    let matter = |refund: &str| json!({ "reason": "refund_terminal_outcome_conflict", "observation": { "refundId": refund, "status": "succeeded" }, "at": AT });
    let said = |acknowledgement: Value| {
        let mut said = matter("wfr_1");
        said["at"] = json!("later");
        said["acknowledgement"] = acknowledgement;
        said
    };
    let first = json!({ "by": "usr_1", "reason": "Checked", "at": AT });
    let mut state = quoted();
    for data in [matter("wfr_1"), matter("wfr_2")] {
        state = after(state, REFUND_ATTENTION_RECORDED, data).unwrap();
    }
    let unread = state.clone();
    // One that says nothing changes nothing.
    for nothing in [json!(null), json!(""), json!(false), json!(0)] {
        state = after(state, REFUND_ATTENTION_RECORDED, said(nothing)).unwrap();
        assert_eq!(state, unread);
    }
    let mut kept = matter("wfr_1");
    kept["acknowledgement"] = first.clone();
    for data in [
        said(first),
        said(json!({ "by": "usr_2", "reason": "Again", "at": AT })),
        matter("wfr_1"),
    ] {
        state = after(state, REFUND_ATTENTION_RECORDED, data).unwrap();
        assert_eq!(state["refundAttention"], json!([kept, matter("wfr_2")]));
    }
    // A stored null is no acknowledgement, and a new matter may bring its own.
    let mut open = matter("wfr_1");
    open["acknowledgement"] = Value::Null;
    let open = with(quoted(), json!({ "refundAttention": [open] }));
    for state in [open, quoted()] {
        let state = after(state, REFUND_ATTENTION_RECORDED, kept.clone()).unwrap();
        assert_eq!(state["refundAttention"], json!([kept]));
    }
}

#[test]
fn refund_operations_and_attention_fold_as_the_incumbent() {
    let refused = json!({ "refundId": "wfr_1", "status": "intent", "exception": "authority-refused", "amount": "1.00" });
    let state = after(quoted(), REFUND_OPERATION_RECORDED, refused).unwrap();
    assert_eq!(state["refunds"]["wfr_1"]["status"], json!("refused"));
    let state = after(
        state,
        REFUND_OPERATION_RECORDED,
        json!({ "refundId": "wfr_1", "status": "reserved", "exception": null }),
    )
    .unwrap();
    assert_eq!(
        state["refunds"],
        json!({ "wfr_1": { "refundId": "wfr_1", "status": "reserved", "exception": null } })
    );
    let state = after(
        state,
        REFUND_OPERATION_RECORDED,
        json!({ "refundId": true }),
    )
    .unwrap();
    assert!(state["refunds"].get("true").is_some());
    // Null refunds spread nothing.
    let none = after(
        with(quoted(), json!({ "refunds": null })),
        REFUND_OPERATION_RECORDED,
        json!({ "refundId": "wfr_2" }),
    )
    .unwrap();
    assert_eq!(none["refunds"], json!({ "wfr_2": { "refundId": "wfr_2" } }));
    let observation = json!({ "reason": "refund_observation_conflict", "observation": { "refundId": "wfr_1", "processorRefundReference": "re_1", "amount": "1.00", "currencyCode": "usd", "status": "succeeded", "evidenceId": "ev_1", "at": AT } });
    let once = after(quoted(), REFUND_ATTENTION_RECORDED, observation.clone()).unwrap();
    // The same key, from other evidence, is already recorded.
    let mut again = observation.clone();
    again["observation"]["evidenceId"] = json!("ev_2");
    let twice = after(once.clone(), REFUND_ATTENTION_RECORDED, again).unwrap();
    assert_eq!(twice["refundAttention"], json!([observation]));
    // 1.0 and 1 render alike in the key.
    let mut number = observation.clone();
    number["observation"]["amount"] = json!(1.0);
    let numbered = after(once.clone(), REFUND_ATTENTION_RECORDED, number.clone()).unwrap();
    let mut integer = number.clone();
    integer["observation"]["amount"] = json!(1);
    assert_eq!(
        after(numbered, REFUND_ATTENTION_RECORDED, integer).unwrap()["refundAttention"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let reservation = json!({ "reason": "reservation-after-refusal", "reservation": { "accountId": "acc_1", "fundingId": "wfp_1", "refundId": "wfr_1", "currencyCode": "usd", "amount": "1.00", "reservationId": "rsv_1" }, "at": AT });
    assert_eq!(
        after(once, REFUND_ATTENTION_RECORDED, reservation).unwrap()["refundAttention"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    // A malformed attention is only keyed against an existing entry.
    let first = after(
        quoted(),
        REFUND_ATTENTION_RECORDED,
        json!({ "reason": "x" }),
    )
    .unwrap();
    assert_eq!(first["refundAttention"], json!([{ "reason": "x" }]));
    assert_eq!(
        after(first, REFUND_ATTENTION_RECORDED, observation),
        Err(Stop::Poison)
    );
}

#[test]
fn fraud_warnings_append() {
    let state = fold(&[
        (QUOTED, quote()),
        (FRAUD_WARNING_RECORDED, json!({ "warningId": "fw_1" })),
        (FRAUD_WARNING_RECORDED, json!({})),
    ])
    .unwrap();
    assert_eq!(state["fraudWarningIds"], json!(["fw_1", null]));
    let text = after(
        with(quoted(), json!({ "fraudWarningIds": "a\u{1F0CF}" })),
        FRAUD_WARNING_RECORDED,
        json!({ "warningId": 1 }),
    )
    .unwrap();
    assert_eq!(text["fraudWarningIds"], json!(["a", "\u{1F0CF}", 1]));
}

/// The fold's throws quarantine the stream.
#[test]
fn the_fold_throws_as_the_incumbent() {
    for amount in [
        json!(5),
        json!(null),
        json!("5."),
        json!(".5"),
        json!("5.555"),
        json!("-1.00"),
        json!("1e2"),
        json!("10000000000.00"),
        json!("\u{0661}.00"),
    ] {
        assert_eq!(
            after(quoted(), REFUNDED, json!({ "refundAmount": amount })),
            Err(Stop::Poison),
            "{amount}"
        );
    }
    assert!(
        after(
            quoted(),
            REFUNDED,
            json!({ "refundAmount": "0009999999999.99" })
        )
        .is_ok()
    );
    let full = with(quoted(), json!({ "refundedAmount": "9999999999.99" }));
    assert_eq!(
        after(full, REFUNDED, json!({ "refundAmount": "0.01" })),
        Err(Stop::Poison)
    );
    assert_eq!(
        after(
            with(quoted(), json!({ "refundedAmount": 0 })),
            REFUNDED,
            json!({ "refundAmount": "1.00" })
        ),
        Err(Stop::Poison)
    );
    assert_eq!(
        after(
            with(quoted(), json!({ "disputes": null })),
            CAPTURED,
            json!({})
        ),
        Err(Stop::Poison)
    );
    let mut bare = quoted();
    bare.remove("disputes");
    assert_eq!(after(bare, CAPTURED, json!({})), Err(Stop::Poison));
    for (disputes, status) in [
        (json!(["lost"]), "disputed"),
        (json!(["won"]), "captured"),
        (json!("x"), "disputed"),
        (json!(""), "captured"),
        (json!(3), "captured"),
    ] {
        let state = after(
            with(quoted(), json!({ "disputes": disputes })),
            CAPTURED,
            json!({}),
        )
        .unwrap();
        assert_eq!(state["status"], json!(status));
    }
    for attention in [json!({}), json!("x"), json!(1)] {
        assert_eq!(
            after(
                with(quoted(), json!({ "refundAttention": attention })),
                REFUND_ATTENTION_RECORDED,
                json!({ "reason": "x" })
            ),
            Err(Stop::Poison)
        );
    }
    for entry in [
        json!(null),
        json!({ "reason": "x" }),
        json!({ "reason": "reservation-after-refusal" }),
        json!("x"),
    ] {
        assert_eq!(
            after(
                with(quoted(), json!({ "refundAttention": [entry] })),
                REFUND_ATTENTION_RECORDED,
                json!({ "reason": "x", "observation": {} })
            ),
            Err(Stop::Poison)
        );
    }
    for ids in [json!(null), json!({}), json!(1), json!(true)] {
        assert_eq!(
            after(
                with(quoted(), json!({ "fraudWarningIds": ids })),
                FRAUD_WARNING_RECORDED,
                json!({})
            ),
            Err(Stop::Poison)
        );
    }
    let mut bare = quoted();
    bare.remove("fraudWarningIds");
    assert_eq!(
        after(bare, FRAUD_WARNING_RECORDED, json!({})),
        Err(Stop::Poison)
    );
}

/// Shapes whose JavaScript result this port does not rebuild stall.
#[test]
fn unported_shapes_stall() {
    for (state, kind, data, name) in [
        (
            json!({ "refunds": [1] }),
            REFUND_OPERATION_RECORDED,
            json!({ "refundId": "a" }),
            "refunds",
        ),
        (
            json!({ "refunds": "ab" }),
            REFUND_OPERATION_RECORDED,
            json!({ "refundId": "a" }),
            "refunds",
        ),
        (
            json!({}),
            REFUND_OPERATION_RECORDED,
            json!({ "refundId": ["a"] }),
            "refundId",
        ),
        (
            json!({}),
            REFUND_OPERATION_RECORDED,
            json!({ "refundId": {} }),
            "refundId",
        ),
        (
            json!({ "disputes": ["won"] }),
            DISPUTE_RECORDED,
            json!({ "disputeId": "a" }),
            "disputes",
        ),
        (
            json!({}),
            DISPUTE_RECORDED,
            json!({ "disputeId": [1] }),
            "disputeId",
        ),
    ] {
        assert_eq!(
            after(with(quoted(), state), kind, data),
            Err(Stop::Shape(name))
        );
    }
}

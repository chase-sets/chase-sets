use super::wallet::{Capture, Proceeds, Rule, Standing, Wallet, amount, signed_cents};
use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
/// The fixture's activation, a day before its facts.
const STARTED: i64 = 1_795_996_800_000;
const CONTRACT: &str = include_str!("../../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../../context.json");
const INDEX: &str = include_str!("../../../../../../index.ts");
const PROJECTION_TS: &str = include_str!("../../fulfillment-source-projection.ts");
const POLICY_TS: &str = include_str!("../../label-postage-policy.ts");
const RUNTIME: &str = include_str!("../../../../api/runtime.ts");
const DOMAIN: &str = include_str!("../../../../domain/domain.ts");
const PREPAID_TS: &str = include_str!("../../../../domain/prepaid.ts");
const KEPT: &str =
    include_str!("../../../wallet-funding-source/wallet-funding-source-projection.ts");
const COMMON: &str = include_str!("../../../../../../support/runtime-support/common.ts");
const MONEY: &str = include_str!("../../../../../../../../contracts/primitives/money.ts");

const PROVIDER: &str = "lbl_1";
/// sha256 of `shp_1`, a NUL and `lbl_1`, its first 26 hexadecimal digits.
const DIGEST: &str = "89232ac43303b75433fab8bccc";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "fulfillment.shipment-shp_1".into(),
        version: 7,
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

/// `base` with members replaced; a member given as null is stored null.
pub(crate) fn with(mut base: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        base[key] = value.clone();
    }
    base
}

fn without(mut base: Value, member: &str) -> Value {
    base.as_object_mut().unwrap().remove(member).unwrap();
    base
}

fn attached() -> Value {
    json!({
        "shipmentId": "shp_1", "postageProviderLabelId": " lbl_1 ", "postageAmountCents": 512,
        "postageCurrency": " USD ", "attachedAt": "2026-12-01T09:00:00+02:00",
    })
}

fn shipment() -> Value {
    json!({ "order_id": "ord_1", "seller_account_id": "acc_s" })
}

/// What `then` makes of the attached label.
fn label<T>(data: Value, then: impl FnOnce(Label<'_>) -> T) -> Result<T, Stop> {
    let row = fact(LABEL_ATTACHED, data);
    let source = shipment();
    let read = Label::read(
        &row,
        row.payload.as_object().unwrap(),
        source.as_object().unwrap(),
        STARTED,
    )?;
    Ok(then(read))
}

/// The label's outcome for a wallet in `currency`.
fn outcome(data: Value, currency: &str) -> Result<Outcome, Stop> {
    label(data, |label| match label.cents() {
        Err(outcome) => Ok(outcome),
        Ok(cents) => label.outcome(cents, currency),
    })?
}

/// The recorded postage of the attached label.
fn recorded() -> Value {
    json!({
        "shipment_id": "shp_1", "label_identity": "provider:lbl_1",
        "postage_provider_label_id": PROVIDER, "order_id": "ord_1", "seller_account_id": "acc_s",
        "postage_amount_cents": 512, "postage_currency": "usd", "outcome": "debit-posted",
        "debit_ledger_entry_id": format!("led_postage_debit_{DIGEST}"),
        "refund_ledger_entry_id": null, "refund_reference": null, "refund_status": null,
        "policy_version": POLICY,
    })
}

fn refund() -> Value {
    json!({
        "shipmentId": "shp_1", "postageProviderLabelId": " lbl_1", "refundStatus": " Refunded ",
        "refundReference": "ref_1", "resolvedAt": "2026-12-03T00:00:00.000Z",
    })
}

fn settle<T>(
    data: Value,
    row: Option<Value>,
    then: impl FnOnce(Settled<'_>) -> T,
) -> Result<T, Stop> {
    let event = fact(LABEL_REFUND, data);
    let refund = Refund::read(&event, event.payload.as_object().unwrap())?;
    let settled = refund.settle(row.as_ref().and_then(Value::as_object))?;
    Ok(then(settled))
}

pub(crate) fn fold(history: &[(&str, Value)]) -> Result<Wallet, Stop> {
    let history: Vec<_> = history
        .iter()
        .map(|(kind, data)| fact(kind, data.clone()))
        .collect();
    Wallet::fold(&history)
}

fn opened(currency: &str) -> (&'static str, Value) {
    let data = json!({ "accountId": "acc_s", "currencyCode": currency, "openedAt": AT });
    (wallet::OPENED, data)
}

fn entry(id: &str, direction: &str, amount: &str, extra: Value) -> (&'static str, Value) {
    let data = json!({
        "accountId": "acc_s", "ledgerEntryId": id, "kind": "sale", "direction": direction,
        "amount": amount, "currencyCode": "usd", "fundsStatus": "available", "orderId": null,
        "paymentId": null, "payoutId": null, "description": null, "postedAt": AT,
    });
    (wallet::POSTED, with(data, extra))
}

fn posting(at: &Value) -> Posting<'_> {
    Posting {
        account: "acc_s".into(),
        entry: "led_1".into(),
        kind: "platform-purchase",
        credit: false,
        cents: 512,
        pending: false,
        order: Some("ord_1".into()),
        payment: None,
        description: "Postage ".into(),
        overdraw: true,
        prepaid: Prepaid::Untouched,
        at: Some(at),
    }
}

/// The revisions are those `computeWalletBalanceRevision` makes of the same states.
#[test]
fn a_wallet_tells_its_balances_and_their_revision() {
    let none = Wallet::default();
    assert_eq!((none.account(), none.available()), (None, 0));
    assert_eq!(none.revision(), "wbr_c65a1f43872b494b8c19a0f6");

    let mut wallet = fold(&[opened("usd")]).unwrap();
    assert_eq!(wallet.account(), Some("acc_s"));
    assert_eq!(wallet.revision(), "wbr_d5a0e2f4c02f404570b4dc92");

    let entered = json!({ "enteredAt": "2026-12-02T00:00:00.000Z" });
    let more = [
        entry(
            "led_1",
            "credit",
            "5.00",
            json!({ "fundsStatus": "pending" }),
        ),
        entry("led_2", "debit", "2.00", json!({})),
        (wallet::ENTERED, entered),
    ];
    wallet.record(&more).unwrap();
    assert!(wallet.has("led_2") && !wallet.has("led_3"));
    assert_eq!((wallet.available(), wallet.pending()), (-200, 500));
    assert_eq!(wallet.status(), Standing::Negative);
    assert_eq!(wallet.revision(), "wbr_14ae9fc4ba6b49a114dd4391");

    wallet
        .record(&[(wallet::COLLECTIONS, json!({ "openedAt": AT }))])
        .unwrap();
    assert_eq!(wallet.status().name(), "collections");
    // It owes money still, so only what takes it above zero is told.
    let recovers = |cents| {
        let at = json!(AT);
        let posting = Posting {
            credit: true,
            cents,
            entry: "led_3".into(),
            ..posting(&at)
        };
        wallet.post(&posting).unwrap().len()
    };
    assert_eq!((recovers(199), recovers(200)), (1, 2));
}

#[test]
fn the_replay_matches_the_worker_graph_contract_and_the_context() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    let context: Value = serde_json::from_str(MANIFEST).unwrap();
    let named = |within: &Value, list: &str| -> Value {
        let found: Vec<_> = within[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|entry| entry["projectionName"] == json!(PROJECTION))
            .collect();
        assert_eq!(found.len(), 1);
        found[0].clone()
    };
    assert!(REPLAY.valid());
    let runner = named(&contract, "runners");
    assert_eq!(runner["subscriptionName"], json!(REPLAY.subscription));
    assert_eq!(runner["handlerKind"], json!("projection"));
    assert_eq!(runner["sourceContextName"], json!(REPLAY.source));
    assert_eq!(runner["targetContextName"], json!(REPLAY.target));
    assert_eq!(runner["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(runner["checkpointKey"], json!(REPLAY.checkpoint));
    assert_eq!(runner["errorPolicy"], json!("strict-per-stream"));
    assert_eq!(
        runner["checkpointBatchSize"],
        json!(REPLAY.checkpoint_stride.get())
    );
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
        "streamPrefixes",
    ] {
        assert_eq!(runner[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(runner["inlineApply"], json!(false));
    assert_eq!(runner["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:{}.{}", REPLAY.target, REPLAY.projection)
    );
    let group = named(&context, "projectionGroups");
    assert_eq!(group["resetStrategy"], json!("replay-only"));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(group["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(group["requiredDuringBootstrap"], json!(false));
    // Its handlers append, but it is not declared a reaction.
    assert!(group.get("handlerKind").is_none());
    assert!(group.get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let subscription = named(&context, "eventSubscriptions");
    assert_eq!(subscription["sourceContextName"], json!(REPLAY.source));
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            INDEX,
            "              \"fulfillment.settlement-fulfillment-source-projection\": () =>",
            "        \"inventory.settlement-inventory-recovery-workflow\"",
            0x2b05_4d8a_348a_8070,
        ),
        (
            PROJECTION_TS,
            "function stableLedgerEntryId(",
            "",
            0x8363_4598_b21f_32b4,
        ),
        (
            POLICY_TS,
            "export const MARKETPLACE_LABEL_POSTAGE_POLICY_VERSION",
            "",
            0x6c6d_57dd_6112_4d14,
        ),
        (
            RUNTIME,
            "  async function ensureWallet(",
            "  async function commitSpendHoldChange(",
            0x34e3_1785_f347_faff,
        ),
        (
            RUNTIME,
            "    loadWalletState: async (accountId) => {",
            "    getWallet: (accountId)",
            0x5784_6b03_39db_f876,
        ),
        (
            RUNTIME,
            "    async creditSellerCapture(params, context) {",
            "Wallet ledger entry posting did not converge.",
            0x3763_f250_3121_88f7,
        ),
        (
            RUNTIME,
            "  async function commitSpendHoldChange(",
            "\n  }\n",
            0x43a0_c656_af07_3297,
        ),
        (
            RUNTIME,
            "    async refundBalanceCredit(",
            "\n    },\n",
            0x5582_ef38_0d34_70e5,
        ),
        (
            DOMAIN,
            "export function balanceCreditLedgerEntryId(",
            "/** The only computation of when",
            0xf0c5_c114_c5a7_764a,
        ),
        (
            DOMAIN,
            "    case \"ChargeSpendHold\": {",
            "    case \"RefundBalanceCredit\": {",
            0x62c6_f78a_5668_36a4,
        ),
        (
            RUNTIME,
            "  async function prepaidSpendRuleFor(",
            "  async function getSpendableBalance(",
            0x37a2_5237_0249_e758,
        ),
        (
            RUNTIME,
            "    async chargeSpendHold(",
            "\n    },\n",
            0xda08_8df7_1a90_1b4f,
        ),
        (
            PREPAID_TS,
            "export function drawPrepaidPortions(",
            "\n}\n",
            0xb888_4a3e_0a5c_448e,
        ),
        (
            DOMAIN,
            "    case \"RefundBalanceCredit\": {",
            "    case \"ReleaseSpendHold\": {",
            0xcc29_0a5d_22bf_57f7,
        ),
        (
            DOMAIN,
            "export const initialWalletState",
            "\n};\n",
            0xc78e_09d4_0e5d_d1b2,
        ),
        (
            DOMAIN,
            "export function prepaidClawbackLedgerEntryId(",
            "\n}\n",
            0xff42_a4ca_0e9b_d2ef,
        ),
        (
            DOMAIN,
            "/** What a credit that returns an earlier spend",
            "function hasLedgerEntry(",
            0xf7b8_6a5c_8c50_5763,
        ),
        (
            RUNTIME,
            "    async planPayoutDebits(",
            "\n    },\n",
            0xe702_18ef_0055_f6a0,
        ),
        (
            DOMAIN,
            "function hasLedgerEntry(",
            "  switch (command.type) {",
            0x18f5_68ec_ba82_a783,
        ),
        (
            DOMAIN,
            "    case \"OpenWallet\":",
            "    case \"PostLedgerEntry\":",
            0xda06_d72c_80b4_eeda,
        ),
        (
            DOMAIN,
            "    case \"PostLedgerEntry\":",
            "    case \"MarkLedgerEntryAvailable\": {",
            0xc8e6_3da0_93d7_7dd5,
        ),
        (
            DOMAIN,
            "    case \"MarkLedgerEntryAvailable\": {",
            "    case \"EvaluateNegativeBalanceCollections\": {",
            0x0c7a_1c94_2780_34df,
        ),
        (
            DOMAIN,
            "    case \"ReleaseSpendHold\": {",
            "    case \"RetireSpendHold\": {",
            0x878b_2a9a_fb43_cafa,
        ),
        (
            DOMAIN,
            "export const evolveWallet",
            "",
            0x808e_eed9_ec59_d366,
        ),
        (
            PREPAID_TS,
            "export function sumPrepaidPortions(",
            "/** Prepaid money a new purchase may use",
            0xda9a_0b79_702f_7d75,
        ),
        (
            PREPAID_TS,
            "/** Prepaid money a new purchase may use",
            "\n}\n",
            0xa7f0_8a82_5a6b_d205,
        ),
        (
            DOMAIN,
            "export function walletSpendableBalanceAmount(",
            "\n}\n",
            0xc59b_9eef_91eb_ca6b,
        ),
        (
            PREPAID_TS,
            "/** Takes up to `amount`",
            "/**\n * Decides a refund reservation",
            0x68f6_2652_34b6_9b6e,
        ),
        (
            COMMON,
            "export function normalizeOptionalText(",
            "export function normalizePayoutStatus(",
            0x39f2_7bcf_51c6_8aea,
        ),
        (
            MONEY,
            "export const MONEY_AMOUNT_MAX_CENTS",
            "export function normalizeMoneyAmount(",
            0x9551_2869_e34d_b905,
        ),
        (
            MONEY,
            "export function addSignedMoneyAmounts(",
            "export function subtractNonNegativeMoneyAmounts(",
            0xd867_6b8e_3560_b594,
        ),
        (
            DOMAIN,
            "    case \"CreditPrepaidFunding\": {",
            "    case \"ReservePrepaidRefund\": {",
            0x4938_3bab_37a0_1086,
        ),
        (
            DOMAIN,
            "    case \"RecordPrepaidDisputeLost\": {",
            "    default:\n",
            0xd2e8_24c7_0575_e920,
        ),
        (MONEY, "function formatCents(", "", 0x0da2_6b76_084f_ff95),
        (
            RUNTIME,
            "  async function loadPrepaidFundingLots(",
            "\n  }\n",
            0x6c7b_1af1_fcfc_ea7c,
        ),
        (
            DOMAIN,
            "    case \"EvaluateNegativeBalanceCollections\": {",
            "    case \"PlaceSpendHold\": {",
            0xd512_4c3f_8c99_a713,
        ),
        (
            DOMAIN,
            "    case \"PlaceSpendHold\": {",
            "    case \"ChargeSpendHold\": {",
            0x4036_f3f2_4740_d9d7,
        ),
        (
            RUNTIME,
            "    async reserveSpendHold(",
            "\n    },\n",
            0x6472_2bff_7ec2_c435,
        ),
        (
            PREPAID_TS,
            "export function prepaidLotRemainingAmount(",
            "/** Prepaid money a new purchase may use",
            0x1361_75ad_83ab_e5f1,
        ),
        (
            PREPAID_TS,
            "export function prepaidRefundableAmount(",
            "\n}\n",
            0x2b65_4b3a_da8b_7f9b,
        ),
        (
            PREPAID_TS,
            "export function evaluatePrepaidRefundCommit(",
            "",
            0xd9b6_6374_96b1_d057,
        ),
        (
            DOMAIN,
            "export function outsidePrepaidRefundId(",
            "\nexport const evolveWallet",
            0x4d4b_74ee_14fe_4f8a,
        ),
        (
            DOMAIN,
            "    case \"SettleOutsidePrepaidRefunds\": {",
            "    case \"RecordPrepaidDisputeLost\": {",
            0x8fdf_24dc_5bed_1750,
        ),
        (
            KEPT,
            "export function walletShowsFact(",
            "\n}\n",
            0x3718_e847_e497_6145,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let text = text.replace('\r', "");
            let start = text.find(from).unwrap();
            let end = match *to {
                "" => text.len(),
                to => start + text[start..].find(to).unwrap(),
            };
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

#[test]
fn every_statement_is_the_incumbent_text() {
    let (projection, policy) = (PROJECTION_TS.replace('\r', ""), POLICY_TS.replace('\r', ""));
    for (source, sql) in [
        (&projection, CREATED_SQL),
        (&projection, DISPATCHED_SQL),
        (&projection, DELIVERED_SQL),
        (&projection, RETURNED_SQL),
        (&projection, EXCEPTION_SQL),
        (&policy, ACTIVATION_SQL),
        (&projection, SOURCE_SQL),
        (&projection, LABEL_SQL),
        (&projection, RECORDED_SQL),
        (&projection, CONFLICT_SQL),
        (&projection, REFUND_LABEL_SQL),
        (&projection, LINKED_SQL),
        (&projection, STATUS_SQL),
        (&projection, REFUNDED_SQL),
    ] {
        assert_eq!(source.matches(&format!("`{sql}`,")).count(), 1, "{sql}");
    }
}

#[test]
fn a_shipment_fact_writes_its_row() {
    let values = |kind: &str, data: Value| match plan(&fact(kind, data)).unwrap().unwrap() {
        Step::Row(statement) => (statement.sql, statement.values),
        step => panic!("{step:?}"),
    };
    let created = json!({
        "shipmentId": "shp_1", "orderId": "ord_1", "buyerAccountId": "acc_b",
        "sellerAccountId": "acc_s", "createdAt": AT, "trackingIdentifier": "ignored",
    });
    assert_eq!(
        values(CREATED, created),
        (
            CREATED_SQL,
            vec![
                s("shp_1"),
                s("ord_1"),
                s("acc_b"),
                s("acc_s"),
                None,
                s(AT),
                s("7")
            ]
        )
    );
    for (kind, sql, at) in [
        (DISPATCHED, DISPATCHED_SQL, "dispatchedAt"),
        (RETURNED, RETURNED_SQL, "returnedAt"),
        (EXCEPTION_RAISED, EXCEPTION_SQL, "raisedAt"),
    ] {
        assert_eq!(
            values(kind, json!({ "shipmentId": 5, at: AT })),
            (sql, vec![s("5"), s(AT), s("7")])
        );
    }
    for (tracking, bound) in [
        (json!({ "trackingIdentifier": "1Z" }), s("1Z")),
        (json!({ "trackingIdentifier": null }), None),
        (json!({}), None),
    ] {
        let data = with(
            json!({ "shipmentId": "shp_1", "deliveredAt": AT }),
            tracking,
        );
        assert_eq!(
            values(DELIVERED, data),
            (DELIVERED_SQL, vec![s("shp_1"), bound, s(AT), s("7")])
        );
    }
    assert_eq!(
        plan(&fact(DISPATCHED, json!({ "shipmentId": [] }))),
        Err(Stop::Coercion)
    );
}

#[test]
fn a_void_does_nothing_and_a_payload_that_is_no_object_stalls() {
    assert_eq!(
        plan(&fact(LABEL_VOIDED, json!({ "shipmentId": [] }))),
        Ok(Some(Step::Nothing))
    );
    assert_eq!(
        plan(&fact("fulfillment.shipment.packed", json!([]))),
        Ok(None)
    );
    for kind in EVENT_TYPES {
        assert_eq!(plan(&fact(kind, json!([]))), Err(Stop::Data), "{kind}");
    }
}

#[test]
fn postage_needs_its_activation() {
    let row = |policy: Value, at: Value| {
        let row = json!({ "policy_version": policy, "activated_at": at });
        activated(row.as_object())
    };
    assert_eq!(
        row(json!(POLICY), json!("2026-11-30T00:00:00.000Z")),
        Ok(STARTED)
    );
    assert_eq!(row(json!("v0"), json!(AT)), Err(Stop::Data));
    assert_eq!(row(json!(POLICY), json!("never")), Err(Stop::Data));
    assert_eq!(activated(None), Err(Stop::Data));
}

#[test]
fn a_label_is_debited_skipped_or_refused_in_the_incumbent_order() {
    let given = |extra: Value| outcome(with(attached(), extra), "usd");
    assert_eq!(given(json!({})), Ok(Outcome::Posted(512)));
    assert_eq!(
        given(json!({ "postageAmountCents": 512.0 })),
        Ok(Outcome::Posted(512))
    );
    assert_eq!(
        given(json!({ "postageAmountCents": null, "postageProviderLabelId": null })),
        Ok(Outcome::NullAmount)
    );
    // A missing amount is not a null one.
    assert_eq!(
        outcome(without(attached(), "postageAmountCents"), "usd"),
        Ok(Outcome::InvalidAmount)
    );
    for id in [json!(null), json!(" \u{feff}")] {
        assert_eq!(
            given(json!({ "postageProviderLabelId": id, "postageAmountCents": 0 })),
            Ok(Outcome::MissingLabel)
        );
    }
    for cents in [
        json!(0),
        json!(-5),
        json!(1.5),
        json!("512"),
        json!(true),
        json!([]),
        json!(9_007_199_254_740_992_u64),
    ] {
        assert_eq!(
            given(json!({ "postageAmountCents": cents, "postageCurrency": "eur" })),
            Ok(Outcome::InvalidAmount)
        );
    }
    for currency in [json!("eur"), json!(""), json!(null)] {
        assert_eq!(
            given(json!({ "postageCurrency": currency })),
            Ok(Outcome::CurrencyMismatch)
        );
    }
    assert_eq!(outcome(attached(), "eur"), Ok(Outcome::CurrencyMismatch));
    // `centsToMoneyAmount` holds no more than this.
    assert_eq!(
        given(json!({ "postageAmountCents": 999_999_999_999_i64 })),
        Ok(Outcome::Posted(999_999_999_999))
    );
    assert_eq!(
        given(json!({ "postageAmountCents": 1_000_000_000_000_i64 })),
        Err(Stop::Poison)
    );
    // Only text has a `trim`.
    for member in ["postageProviderLabelId", "postageCurrency"] {
        assert_eq!(given(json!({ member: 5 })), Err(Stop::Poison));
    }
    // Before the activation nothing else is asked.
    let row = fact(LABEL_ATTACHED, json!({ "postageAmountCents": null }));
    let data = row.payload.as_object().unwrap();
    let source = shipment();
    let read = |at| Label::read(&row, data, source.as_object().unwrap(), at).unwrap();
    let recorded = instant(AT).unwrap();
    assert_eq!(read(recorded + 1).cents(), Err(Outcome::Historical));
    assert_eq!(read(recorded).cents(), Err(Outcome::NullAmount));
}

#[test]
fn an_attached_label_is_recorded_with_its_outcome() {
    let entry = format!("led_postage_debit_{DIGEST}");
    let insert = |data: Value, outcome| label(data, |label| label.insert(outcome)).unwrap();
    let head = |identity: &str, provider: Option<String>| {
        vec![
            s("shp_1"),
            s(identity),
            provider,
            s("evt_1"),
            s("ord_1"),
            s("acc_s"),
            s("512"),
            s("usd"),
        ]
    };
    let tail = [s(POLICY), s(AT), s("2026-12-01T09:00:00+02:00"), s("7")];
    let mut values = head("provider:lbl_1", s(PROVIDER));
    values.extend([s("debit-posted"), None, s("false"), s(&entry)]);
    values.extend(tail.clone());
    assert_eq!(
        insert(attached(), Outcome::Posted(512)),
        Ok(Statement {
            sql: LABEL_SQL,
            values
        })
    );
    let unnamed = with(attached(), json!({ "postageProviderLabelId": null }));
    let mut values = head("event:evt_1", None);
    values.extend([
        s("refused-missing-provider-label-id"),
        s("missing-provider-label-id"),
        s("true"),
        None,
    ]);
    values.extend(tail);
    assert_eq!(
        insert(unnamed, Outcome::MissingLabel),
        Ok(Statement {
            sql: LABEL_SQL,
            values
        })
    );
    for (outcome, name, reason, review) in [
        (
            Outcome::Historical,
            "skipped-historical",
            "historical",
            "false",
        ),
        (
            Outcome::NullAmount,
            "skipped-null-amount",
            "null-amount",
            "false",
        ),
        (
            Outcome::InvalidAmount,
            "refused-invalid-amount",
            "invalid-amount",
            "true",
        ),
        (
            Outcome::CurrencyMismatch,
            "refused-currency-mismatch",
            "currency-mismatch",
            "true",
        ),
    ] {
        let values = insert(attached(), outcome).unwrap().values;
        assert_eq!(values[8..12], [s(name), s(reason), s(review), None]);
    }
    let debit = label(attached(), |label| {
        let posting = label.debit(512).unwrap();
        assert_eq!(posting.at, Some(&json!("2026-12-01T09:00:00+02:00")));
        assert_eq!(posting.prepaid, Prepaid::Spends);
        (
            posting.account,
            posting.entry,
            posting.credit,
            posting.order,
            posting.description,
        )
    });
    assert_eq!(
        debit,
        Ok((
            "acc_s".into(),
            entry,
            false,
            s("ord_1"),
            "Marketplace label postage for shipment shp_1".into()
        ))
    );
}

#[test]
fn a_repeated_label_changes_nothing_and_a_conflicting_one_is_marked() {
    let conflict = |data: Value, row: Value, outcome| {
        label(data, |label| label.conflict(row.as_object(), outcome)).unwrap()
    };
    let posted = Outcome::Posted(512);
    assert_eq!(conflict(attached(), recorded(), posted), Ok(None));
    let marked = Statement {
        sql: CONFLICT_SQL,
        values: vec![s("shp_1"), s("provider:lbl_1"), s("7"), s(AT)],
    };
    for changed in [
        json!({ "order_id": "ord_2" }),
        json!({ "seller_account_id": "acc_2" }),
        json!({ "postage_amount_cents": 513 }),
        json!({ "postage_amount_cents": null }),
        json!({ "postage_currency": null }),
        json!({ "outcome": "skipped-historical" }),
        json!({ "policy_version": "v0" }),
    ] {
        let row = with(recorded(), changed);
        assert_eq!(conflict(attached(), row, posted), Ok(Some(marked.clone())));
    }
    // A null amount equals the stored NULL, and a missing one never does.
    let skipped = |outcome: Outcome| {
        with(
            recorded(),
            json!({ "postage_amount_cents": null, "outcome": outcome.name() }),
        )
    };
    let null = with(attached(), json!({ "postageAmountCents": null }));
    assert_eq!(
        conflict(null, skipped(Outcome::NullAmount), Outcome::NullAmount),
        Ok(None)
    );
    let missing = without(attached(), "postageAmountCents");
    assert_eq!(
        conflict(
            missing,
            skipped(Outcome::InvalidAmount),
            Outcome::InvalidAmount
        ),
        Ok(Some(marked))
    );
    let lost = label(attached(), |label| label.conflict(None, posted)).unwrap();
    assert_eq!(lost, Err(Stop::Poison));
}

#[test]
fn a_refund_is_credited_once_and_linked() {
    let entry = format!("led_postage_refund_{DIGEST}");
    let at = s("2026-12-03T00:00:00.000Z");
    let credited = |posting: &Posting<'_>| {
        assert_eq!(posting.account, "acc_s");
        assert_eq!(posting.entry, entry);
        assert!(posting.credit);
        assert_eq!(
            (posting.cents, posting.order.as_deref()),
            (512, Some("ord_1"))
        );
        assert_eq!(
            posting.description,
            format!(
                "Refund of marketplace label postage for shipment shp_1; reverses led_postage_debit_{DIGEST}"
            )
        );
        let debit = format!("led_postage_debit_{DIGEST}");
        assert_eq!(posting.prepaid, Prepaid::Returns(debit));
    };
    let key = [s("shp_1"), s("provider:lbl_1")];
    settle(refund(), Some(recorded()), |settled| {
        let Settled::Credit(posting, update) = settled else {
            panic!("{settled:?}");
        };
        credited(&posting);
        assert_eq!(update.sql, REFUNDED_SQL);
        assert_eq!(update.values[..2], key);
        assert_eq!(
            update.values[2..],
            [s(&entry), s("ref_1"), at.clone(), s("7")]
        );
    })
    .unwrap();
    // Said again, the refund's entry has to match and only the version moves.
    let linked = with(
        recorded(),
        json!({ "refund_ledger_entry_id": entry, "refund_status": "refunded" }),
    );
    settle(refund(), Some(linked.clone()), |settled| {
        let Settled::Linked(posting, update) = settled else {
            panic!("{settled:?}");
        };
        credited(&posting);
        assert_eq!(update.sql, LINKED_SQL);
        assert_eq!(update.values[2..], [s("7"), at.clone()]);
    })
    .unwrap();
    // Another status, or a label that was never debited, moves no money.
    for (data, row, status) in [
        (json!({ "refundStatus": "Rejected" }), json!({}), "rejected"),
        (
            json!({}),
            json!({ "outcome": "skipped-historical" }),
            "refunded",
        ),
    ] {
        let row = with(recorded(), row);
        settle(with(refund(), data), Some(row), |settled| {
            let Settled::Status(update) = settled else {
                panic!("{settled:?}");
            };
            assert_eq!(update.sql, STATUS_SQL);
            assert_eq!(update.values[2..], [s(status), s("7"), at.clone()]);
        })
        .unwrap();
    }
    // A label that is not the fact's, a second outcome, or a refund whose basis
    // or link is not what was recorded.
    let refused = |data: Value, row: Option<Value>| settle(data, row, |_| ()).unwrap_err();
    assert_eq!(refused(refund(), None), Stop::Poison);
    for data in [
        json!({ "refundStatus": null }),
        json!({ "refundStatus": 5 }),
        json!({ "postageProviderLabelId": " " }),
        json!({ "postageProviderLabelId": null }),
        json!({ "resolvedAt": null }),
    ] {
        let data = with(refund(), data);
        assert_eq!(refused(data, Some(recorded())), Stop::Poison);
    }
    for row in [
        json!({ "refund_status": "rejected" }),
        json!({ "postage_amount_cents": null }),
        json!({ "postage_currency": "eur" }),
        json!({ "postage_provider_label_id": null }),
    ] {
        assert_eq!(refused(refund(), Some(with(recorded(), row))), Stop::Poison);
    }
    for row in [
        json!({ "refund_ledger_entry_id": "led_other" }),
        json!({ "outcome": "skipped-historical" }),
    ] {
        assert_eq!(
            refused(refund(), Some(with(linked.clone(), row))),
            Stop::Poison
        );
    }
}

#[test]
fn money_is_read_as_the_incumbent_reads_it() {
    for (text, cents) in [
        ("0", Some(0)),
        ("-0.00", Some(0)),
        (" 12.5 ", Some(1250)),
        ("-3.07", Some(-307)),
        ("0009999999999.99", Some(999_999_999_999)),
        ("10000000000", None),
        ("99999999999999999999999", None),
        ("--1", None),
        ("- 1", None),
        ("1.", None),
        (".5", None),
        ("1.234", None),
        ("+1", None),
        ("1e2", None),
        ("", None),
        ("-", None),
    ] {
        assert_eq!(signed_cents(text), cents, "{text}");
    }
    assert_eq!(amount(5), Ok("0.05".into()));
    assert_eq!(amount(999_999_999_999), Ok("9999999999.99".into()));
    assert_eq!(amount(1_000_000_000_000), Err(Stop::Poison));
    assert_eq!(amount(-1), Err(Stop::Poison));
}

#[test]
fn a_posting_opens_the_wallet_and_moves_its_standing() {
    let at = json!("2026-12-01T09:00:00+02:00");
    let posting = posting(&at);
    let mut wallet = fold(&[]).unwrap();
    assert_eq!(wallet.currency(), "usd");
    assert_eq!(wallet.post(&posting), Err(Stop::Poison));
    let opening = json!({ "accountId": "acc_s", "currencyCode": "usd", "openedAt": at });
    let opening = vec![(wallet::OPENED, opening)];
    assert_eq!(wallet.open("acc_s", posting.at), Ok(opening.clone()));
    wallet.record(&opening).unwrap();
    assert_eq!(wallet.open("acc_s", posting.at), Ok(vec![]));
    let posted = json!({
        "accountId": "acc_s", "ledgerEntryId": "led_1", "kind": "platform-purchase",
        "direction": "debit", "amount": "5.12", "currencyCode": "usd",
        "fundsStatus": "available", "orderId": "ord_1", "paymentId": null, "payoutId": null,
        "description": "Postage", "postedAt": at,
    });
    let entered = json!({ "accountId": "acc_s", "balanceAmount": "-5.12", "enteredAt": at });
    assert_eq!(
        wallet.post(&posting),
        Ok(vec![
            (wallet::POSTED, posted.clone()),
            (wallet::ENTERED, entered.clone())
        ])
    );
    // A wallet that covers it stays in good standing, and one already below
    // zero is not entered again.
    let sale = entry("led_0", "credit", "5.12", json!({}));
    let covered = fold(&[opened("usd"), sale.clone()]).unwrap();
    assert_eq!(
        covered.post(&posting),
        Ok(vec![(wallet::POSTED, posted.clone())])
    );
    let debt = entry("led_0", "debit", "1.00", json!({}));
    for standing in [wallet::ENTERED, wallet::COLLECTIONS] {
        let below = fold(&[opened("usd"), debt.clone(), (standing, json!({}))]).unwrap();
        assert_eq!(below.post(&posting).unwrap().len(), 1);
        // A credit that clears the debt recovers it.
        let credit = Posting {
            credit: true,
            ..posting.clone()
        };
        let events = below.post(&credit).unwrap();
        let recovered = json!({ "accountId": "acc_s", "balanceAmount": "4.12", "recoveredAt": at });
        assert_eq!(events[1], (wallet::RECOVERED, recovered));
    }
    // Posted already, it is left alone if it is the same entry.
    let same = fold(&[opened("usd"), (wallet::POSTED, posted.clone())]).unwrap();
    assert_eq!(
        same.post_exactly_once(&posting, &Rule::default()),
        Ok(vec![])
    );
    for other in [
        json!({ "kind": "sale" }),
        json!({ "direction": "credit" }),
        json!({ "amount": "5.13" }),
        json!({ "amount": "05.12" }),
        json!({ "currencyCode": "eur" }),
        json!({ "fundsStatus": "pending" }),
        json!({ "orderId": null }),
    ] {
        let held = [opened("usd"), (wallet::POSTED, with(posted.clone(), other))];
        let held = fold(&held).unwrap();
        assert_eq!(
            held.post_exactly_once(&posting, &Rule::default()),
            Err(Stop::Poison)
        );
        assert_eq!(held.post(&posting), Ok(vec![]));
    }
    // Another currency, a total past the largest amount and a time that is none.
    let eur = fold(&[opened("eur")]).unwrap();
    assert_eq!(eur.currency(), "eur");
    assert_eq!(eur.post(&posting), Err(Stop::Poison));
    let floor = entry("led_0", "debit", "9999999999.99", json!({}));
    let floor = fold(&[opened("usd"), floor]).unwrap();
    assert_eq!(floor.post(&posting), Err(Stop::Poison));
    for (at, stop) in [
        (json!(""), Stop::Poison),
        (json!(null), Stop::Poison),
        (json!("December 1, 2026"), Stop::Time),
        (json!(5), Stop::Time),
    ] {
        let posting = self::posting(&at);
        assert_eq!(covered.post(&posting), Err(stop));
        assert_eq!(fold(&[]).unwrap().open("acc_s", posting.at), Err(stop));
    }
}

#[test]
fn a_wallet_is_its_whole_history() {
    let at = json!(AT);
    let balance = |history: &[(&str, Value)]| -> Result<usize, Stop> {
        let wallet = fold(history)?;
        // The entry's effect shows the balance it was decided from.
        let debit = Posting {
            cents: 1,
            ..posting(&at)
        };
        Ok(wallet.post(&debit)?.len())
    };
    // Pending funds do not cover a debit until they are available.
    let pending = entry(
        "led_0",
        "credit",
        "5.00",
        json!({ "fundsStatus": "pending" }),
    );
    let cleared = (
        wallet::AVAILABLE,
        json!({ "ledgerEntryId": "led_0", "amount": "5.00" }),
    );
    assert_eq!(balance(&[opened("usd"), pending.clone()]), Ok(2));
    assert_eq!(balance(&[opened("usd"), pending, cleared.clone()]), Ok(1));
    // Holds and proof credits change neither, and a wallet opened again is new.
    let hold = |amount: &str| json!({ "holdId": "hold_1", "amount": amount });
    let history = [
        (wallet::PROOF_CREDIT, json!({})),
        opened("usd"),
        entry("led_0", "credit", "5.00", json!({})),
        (wallet::HOLD_PLACED, hold("5.00")),
        (wallet::HOLD_RELEASED, hold("5.00")),
        (wallet::HOLD_RETIRED, json!({})),
        (wallet::HOLD_EXPIRY_SET, json!({})),
        (wallet::ENTERED, json!({})),
        (wallet::RECOVERED, json!({})),
    ];
    assert_eq!(balance(&history), Ok(1));
    let mut again = history.to_vec();
    again.push(opened("usd"));
    assert_eq!(balance(&again), Ok(2));
    // What the aggregate throws on, and what this port does not read.
    for (event, stop) in [
        (("settlement.wallet.closed", json!({})), Stop::Poison),
        ((wallet::OPENED, json!([])), Stop::Poison),
        (
            (wallet::OPENED, json!({ "accountId": "acc_s" })),
            Stop::Data,
        ),
        (entry("led_2", "credit", "five", json!({})), Stop::Poison),
        (
            entry("led_2", "credit", "9999999999.99", json!({})),
            Stop::Poison,
        ),
        (
            entry("led_2", "credit", "1.00", json!({ "amount": 1 })),
            Stop::Data,
        ),
        (
            entry("led_2", "credit", "1.00", json!({ "orderId": 1 })),
            Stop::Data,
        ),
        (
            (wallet::AVAILABLE, json!({ "ledgerEntryId": "led_0" })),
            Stop::Data,
        ),
        ((wallet::HOLD_PLACED, hold("-")), Stop::Poison),
        ((wallet::HOLD_RELEASED, hold("")), Stop::Poison),
    ] {
        let credit = entry("led_0", "credit", "5.00", json!({}));
        let kind = event.0;
        let history = [opened("usd"), credit, event];
        assert_eq!(fold(&history).err(), Some(stop), "{kind}");
    }
}

fn proceeds(at: &Value, proceeds: Proceeds, cents: i64) -> Capture<'_> {
    Capture {
        proceeds,
        cents,
        order: "ord_1",
        payment: "pay_1",
        at: Some(at),
    }
}

const SALE: &str = "led_sale_pay_1_ord_1";
const SALE_PENDING: &str = "led_sale_pay_1_ord_1_pending";

/// One leg of a captured sale, as its wallet records it.
fn leg(id: &str, amount: &str, funds: &str, extra: Value) -> (&'static str, Value) {
    let data = json!({
        "fundsStatus": funds, "orderId": "ord_1", "paymentId": "pay_1",
        "description": "Item sale proceeds for order ord_1",
    });
    entry(id, "credit", amount, with(data, extra))
}

/// The leg that offsets what the wallet owed.
fn offset(id: &str, amount: &str, kind: &str, from: &str) -> (&'static str, Value) {
    let description = format!("Negative balance offset from {from} for order ord_1");
    let extra = json!({ "kind": kind, "description": description });
    leg(id, amount, "available", extra)
}

/// An 88.00 sale captured by a wallet that owed 20.00.
fn split() -> Vec<(&'static str, Value)> {
    vec![
        leg(SALE_PENDING, "68.00", "pending", json!({})),
        offset(SALE, "20.00", "sale", "item sale proceeds"),
        (
            wallet::RECOVERED,
            json!({ "accountId": "acc_s", "balanceAmount": "0.00", "recoveredAt": AT }),
        ),
    ]
}

#[test]
fn a_capture_is_pending_once_what_the_wallet_owes_is_offset() {
    let at = json!(AT);
    let sale = proceeds(&at, Proceeds::Sale, 8800);
    let empty = fold(&[opened("usd")]).unwrap();
    let whole = leg(SALE, "88.00", "pending", json!({}));
    assert_eq!(empty.capture(&sale), Ok(vec![whole]));
    let owing = |amount: &str| {
        let debit = entry("led_0", "debit", amount, json!({}));
        fold(&[opened("usd"), debit, (wallet::ENTERED, json!({}))]).unwrap()
    };
    assert_eq!(owing("20.00").capture(&sale), Ok(split()));
    // A wallet that owes more takes all of it.
    let rebate = "led_shipping_allowance_pay_1_ord_1";
    assert_eq!(
        owing("100.00").capture(&proceeds(&at, Proceeds::Rebate, 500)),
        Ok(vec![offset(rebate, "5.00", "rebate", "shipping allowance")])
    );
    let none = proceeds(&at, Proceeds::Sale, 0);
    assert_eq!(empty.capture(&none), Ok(vec![]));
    let refused = |wallet: &Wallet, capture: Capture<'_>| wallet.capture(&capture).unwrap_err();
    assert_eq!(refused(&fold(&[]).unwrap(), sale), Stop::Poison);
    let eur = fold(&[opened("eur")]).unwrap();
    assert_eq!(refused(&eur, sale), Stop::Poison);
    assert_eq!(refused(&empty, Capture { cents: -1, ..sale }), Stop::Poison);
    // A time is read even when there is nothing to post.
    assert_eq!(refused(&empty, Capture { at: None, ..none }), Stop::Poison);
}

#[test]
fn a_capture_already_credited_has_to_be_the_whole_of_it() {
    let at = json!(AT);
    let after = |legs: Vec<(&'static str, Value)>, cents: i64| {
        let history = [vec![opened("usd")], legs].concat();
        let sale = proceeds(&at, Proceeds::Sale, cents);
        fold(&history).unwrap().capture(&sale)
    };
    let available = |at: Value| {
        let data = json!({ "ledgerEntryId": SALE_PENDING, "amount": "68.00", "availableAt": at });
        (wallet::AVAILABLE, data)
    };
    let whole = |extra: Value| vec![leg(SALE, "88.00", "pending", extra)];
    for legs in [
        whole(json!({})),
        vec![leg(SALE, "88.00", "available", json!({}))],
        split(),
        [split(), vec![available(json!(AT))]].concat(),
    ] {
        assert_eq!(after(legs, 8800), Ok(vec![]));
    }
    // What is there has to match even when there is nothing to credit.
    assert_eq!(after(whole(json!({})), 0), Err(Stop::Poison));
    let [rest, taken] = [0, 1].map(|index| split()[index].clone());
    for legs in [
        vec![rest.clone()],
        vec![taken.clone()],
        [split(), vec![available(json!(null))]].concat(),
        vec![rest.clone(), leg(SALE, "20.00", "pending", json!({}))],
        vec![rest.clone(), rest, taken],
        vec![leg(SALE, "87.99", "pending", json!({}))],
        whole(json!({ "kind": "rebate" })),
        whole(json!({ "orderId": "ord_2" })),
        whole(json!({ "paymentId": null })),
        whole(json!({ "payoutId": "po_1" })),
        whole(json!({ "direction": "debit" })),
        whole(json!({ "currencyCode": "eur" })),
    ] {
        assert_eq!(after(legs.clone(), 8800), Err(Stop::Poison), "{legs:?}");
    }
}

#[test]
fn a_debit_that_may_not_overdraw_needs_the_funds() {
    let at = json!(AT);
    let spend = Posting {
        overdraw: false,
        payment: Some("pay_1".into()),
        order: None,
        ..posting(&at)
    };
    let holding = |amount: &str| {
        let credit = entry("led_0", "credit", amount, json!({}));
        fold(&[opened("usd"), credit]).unwrap()
    };
    assert_eq!(holding("5.11").post(&spend), Err(Stop::Poison));
    let events = holding("5.12").post(&spend).unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].1["paymentId"], "pay_1");
    assert_eq!(events[0].1["orderId"], Value::Null);
}

#[test]
fn a_pending_credit_is_made_available_once() {
    let at = json!(AT);
    let due = |amount: &str| {
        let pending = json!({ "fundsStatus": "pending" });
        entry("led_1", "credit", amount, pending)
    };
    let clear = |history: &[(&str, Value)]| fold(history)?.clear("led_1", Some(&at));
    let cleared = |amount: &str| {
        let data = json!({ "accountId": "acc_s", "ledgerEntryId": "led_1", "amount": amount, "availableAt": AT });
        (wallet::AVAILABLE, data)
    };
    let mut history = vec![opened("usd"), due("5.12")];
    assert_eq!(clear(&history), Ok(vec![cleared("5.12")]));
    history.push(cleared("5.12"));
    assert_eq!(clear(&history), Ok(vec![]));
    // One posted as available never waited, and its direction is not looked at.
    let ready = entry("led_1", "debit", "5.12", json!({}));
    assert_eq!(clear(&[opened("usd"), ready]), Ok(vec![]));
    // The amount is the one the entry was posted with, as it was written.
    let terse = [opened("usd"), due("5.1")];
    assert_eq!(clear(&terse), Ok(vec![cleared("5.1")]));

    // What an overdrawn wallet owes is paid from it first.
    let owed = |standing: &'static str| {
        let debit = entry("led_0", "debit", "5.12", json!({}));
        vec![opened("usd"), debit, (standing, json!({}))]
    };
    let recovered = |balance: &str| {
        let data = json!({ "accountId": "acc_s", "balanceAmount": balance, "recoveredAt": AT });
        (wallet::RECOVERED, data)
    };
    for standing in [wallet::ENTERED, wallet::COLLECTIONS] {
        for (amount, balance) in [("5.12", "0.00"), ("6.00", "0.88")] {
            let history = [owed(standing), vec![due(amount)]].concat();
            let expected = vec![cleared(amount), recovered(balance)];
            assert_eq!(clear(&history), Ok(expected), "{standing} {amount}");
        }
        let short = [owed(standing), vec![due("5.11")]].concat();
        assert_eq!(clear(&short), Ok(vec![cleared("5.11")]));
    }
    // A wallet nobody marked as overdrawn is marked when it still is.
    let unmarked = [owed(wallet::RECOVERED), vec![due("0.12")]].concat();
    let entered = json!({ "accountId": "acc_s", "balanceAmount": "-5.00", "enteredAt": AT });
    let expected = vec![cleared("0.12"), (wallet::ENTERED, entered)];
    assert_eq!(clear(&unmarked), Ok(expected));

    // One nobody posted, a pending debit, and a wallet nobody opened.
    let debit = entry(
        "led_1",
        "debit",
        "5.12",
        json!({ "fundsStatus": "pending" }),
    );
    for history in [vec![], vec![opened("usd")], vec![opened("usd"), debit]] {
        assert_eq!(clear(&history), Err(Stop::Poison), "{history:?}");
    }
    let whole = [opened("usd"), due("5.12")];
    let never = fold(&whole).unwrap().clear("led_1", None);
    assert_eq!(never, Err(Stop::Poison));
}

/// An entry of the sale `ord_1` in the payment `pay_1`.
fn of_sale(id: &str, kind: &str, amount: &str, funds: &str) -> (&'static str, Value) {
    let direction = if kind == "refund" { "debit" } else { "credit" };
    let sale =
        json!({ "kind": kind, "fundsStatus": funds, "orderId": "ord_1", "paymentId": "pay_1" });
    entry(id, direction, amount, sale)
}

#[test]
fn a_refund_of_a_whole_sale_takes_its_pending_money_first() {
    let at = json!("2026-12-02T00:00:00.000Z");
    let refund = |cents| Posting {
        entry: "led_refund".into(),
        kind: "refund",
        cents,
        payment: Some("pay_1".into()),
        ..posting(&at)
    };
    let told = |history: &[(&'static str, Value)], posting: &Posting<'_>| {
        let mut wallet = fold(&[&[opened("usd")], history].concat()).unwrap();
        let events = wallet.post(posting).unwrap();
        wallet.record(&events).unwrap();
        let line = |(kind, data): &(&str, Value)| match *kind {
            wallet::AVAILABLE => {
                assert_eq!(
                    (&data["accountId"], &data["availableAt"]),
                    (&json!("acc_s"), &at)
                );
                format!("free {} {}", data["ledgerEntryId"], data["amount"]).replace('"', "")
            }
            wallet::POSTED => {
                assert!(data.get("prepaidPortions").is_none());
                let is_pending = data["fundsStatus"] == "pending";
                let word = if is_pending { "wait" } else { "post" };
                format!("{word} {}", data["amount"]).replace('"', "")
            }
            wallet::ENTERED => format!("enter {}", data["balanceAmount"]).replace('"', ""),
            wallet::RECOVERED => format!("recover {}", data["balanceAmount"]).replace('"', ""),
            other => other.into(),
        };
        let lines: Vec<_> = events.iter().map(line).collect();
        (lines.join(", "), wallet.available(), wallet.pending())
    };
    let sale = of_sale("led_a", "sale", "10.00", "pending");
    let rebate = of_sale("led_b", "rebate", "1.00", "pending");
    let other = entry(
        "led_c",
        "credit",
        "5.00",
        json!({ "fundsStatus": "pending", "orderId": "ord_2", "paymentId": "pay_1" }),
    );
    let both = [sale.clone(), other.clone(), rebate.clone()];
    let freed = "free led_a 10.00, free led_b 1.00, post";
    assert_eq!(
        told(&both, &refund(1100)),
        (format!("{freed} 11.00"), 0, 500)
    );
    assert_eq!(
        told(&both, &refund(1101)),
        (format!("{freed} 11.01, enter -0.01"), -1, 500)
    );
    // A cent less leaves something of the sale to wait for.
    assert_eq!(told(&both, &refund(1099)), ("wait 10.99".into(), 0, 501));
    // The refund that completes the earlier ones frees it, and ends the debt they made.
    let part = of_sale("led_r", "refund", "4.00", "available");
    let entered = (wallet::ENTERED, json!({ "enteredAt": AT }));
    let parts = [sale.clone(), part.clone(), entered.clone()];
    assert_eq!(
        told(&parts, &refund(600)),
        ("free led_a 10.00, post 6.00, recover 0.00".into(), 0, 0)
    );
    // What was made available before counts as credited and is not freed again.
    let split = [of_sale("led_0", "sale", "3.00", "available"), sale.clone()];
    assert_eq!(
        told(&split, &refund(1300)),
        ("free led_a 10.00, post 13.00".into(), 0, 0)
    );
    assert_eq!(told(&split[..1], &refund(300)), ("post 3.00".into(), 0, 0));
    // A debt of another kind neither ends nor begins again.
    let debt = entry("led_d", "debit", "2.00", json!({}));
    for standing in [
        entered,
        (wallet::COLLECTIONS, json!({ "negativeSince": AT })),
    ] {
        let owing = [debt.clone(), standing, sale.clone()];
        assert_eq!(
            told(&owing, &refund(1000)),
            ("free led_a 10.00, post 10.00".into(), -200, 0)
        );
    }
    // Only a refund debit of a named order and payment does it.
    let (order, payment) = (Some("ord_1".to_owned()), Some("pay_1".to_owned()));
    let empty = Some(String::new());
    for (kind, order, payment) in [
        ("platform-purchase", order.clone(), payment.clone()),
        ("refund", None, payment.clone()),
        ("refund", empty.clone(), payment),
        ("refund", order.clone(), None),
        ("refund", order, empty),
    ] {
        let posting = Posting {
            kind,
            order,
            payment,
            ..refund(1100)
        };
        assert_eq!(
            told(&both, &posting),
            ("post 11.00, enter -11.00".into(), -1100, 1600)
        );
    }
    let credit = Posting {
        credit: true,
        ..refund(1100)
    };
    assert_eq!(told(&both, &credit), ("post 11.00".into(), 1100, 1600));
    // Posted already, it frees nothing.
    let again = [
        sale.clone(),
        of_sale("led_refund", "refund", "10.00", "available"),
    ];
    assert_eq!(told(&again, &refund(1000)), (String::new(), -1000, 1000));
    // Refunds that are still pending count too, and are freed after what they are of, also when
    // all of that is available by now.
    let part = of_sale("led_p", "refund", "4.00", "pending");
    let partly = [part.clone(), sale];
    assert_eq!(
        told(&partly, &refund(600)),
        ("free led_a 10.00, free led_p 4.00, post 6.00".into(), 0, 0)
    );
    assert_eq!(
        told(&partly, &refund(599)),
        ("wait 5.99".into(), 0, 1)
    );
    let cleared = [of_sale("led_a", "sale", "10.00", "available"), part];
    assert_eq!(
        told(&cleared, &refund(600)),
        ("free led_p 4.00, post 6.00".into(), 0, 0)
    );
}

/// A refund of a part takes its sale's pending money, and other money only for the rest.
#[test]
fn a_refund_of_a_part_is_pending_with_its_sale() {
    let at = json!("2026-12-02T00:00:00.000Z");
    let refund = |cents| Posting {
        entry: "led_refund".into(),
        kind: "refund",
        cents,
        payment: Some("pay_1".into()),
        ..posting(&at)
    };
    let told = |history: &[(&'static str, Value)], posting: &Posting<'_>| {
        let mut wallet = fold(&[&[opened("usd")], history].concat()).unwrap();
        let events = wallet.post(posting)?;
        wallet.record(&events).unwrap();
        let line = |(kind, data): &(&str, Value)| {
            let text = |name: &str| data.get(name).and_then(Value::as_str).unwrap_or("-");
            match *kind {
                wallet::POSTED => {
                    let own = (&data["orderId"], &data["paymentId"], &data["postedAt"]);
                    assert_eq!(own, (&json!("ord_1"), &json!("pay_1"), &at));
                    assert_eq!(text("description"), posting.description.trim());
                    assert!(data.get("prepaidPortions").is_none());
                    let (id, amount, funds) = ("ledgerEntryId", "amount", "fundsStatus");
                    format!("{} {} {}", text(id), text(amount), text(funds))
                }
                wallet::ENTERED => format!("enter {}", text("balanceAmount")),
                wallet::RECOVERED => format!("recover {}", text("balanceAmount")),
                other => other.into(),
            }
        };
        let lines: Vec<_> = events.iter().map(line).collect();
        Ok::<_, Stop>((lines.join(", "), wallet.available(), wallet.pending()))
    };
    let is = |line: &str, available: i64, pending: i64| Ok((line.to_owned(), available, pending));
    let own = entry("led_own", "credit", "0.32", json!({}));
    let sale = of_sale("led_a", "sale", "10.04", "pending");
    let waits = |id: &str, amount: &str| of_sale(id, "refund", amount, "pending");

    // The seller's other money is not touched, however often a part is refunded.
    let mut history = vec![own.clone(), sale.clone()];
    assert_eq!(
        told(&history, &refund(300)),
        is("led_refund 3.00 pending", 32, 704)
    );
    history.push(waits("led_r1", "3.00"));
    assert_eq!(
        told(&history, &refund(400)),
        is("led_refund 4.00 pending", 32, 304)
    );
    // Added money cannot pay a refund either.
    let added = json!({
        "accountId": "acc_s", "fundingId": "wfp_1", "requestedAmount": "20.00",
        "feeAmount": "0.89", "currencyCode": "usd", "capturedAt": AT,
    });
    let funded = [&history[..], &[(wallet::prepaid::FUNDED, added)]].concat();
    assert_eq!(
        told(&funded, &refund(400)),
        is("led_refund 4.00 pending", 32, 304)
    );

    // What was made available before pays what the pending money does not cover.
    let split = [
        of_sale("led_a", "sale", "9.00", "available"),
        of_sale("led_b", "rebate", "1.04", "pending"),
    ];
    let parts = "led_refund_pending 1.04 pending, led_refund 1.96 available";
    assert_eq!(told(&split, &refund(300)), is(parts, 704, 0));
    assert_eq!(
        told(&split, &refund(104)),
        is("led_refund 1.04 pending", 900, 0)
    );
    let cent = "led_refund_pending 1.04 pending, led_refund 0.01 available";
    assert_eq!(told(&split, &refund(105)), is(cent, 899, 0));
    // Pending refunds that take all of it leave nothing for the next.
    let taken = [&split[..], &[waits("led_r1", "1.04")]].concat();
    assert_eq!(
        told(&taken, &refund(300)),
        is("led_refund 3.00 available", 600, 0)
    );
    let beyond = [&split[..], &[waits("led_r1", "1.05")]].concat();
    assert_eq!(
        told(&beyond, &refund(300)),
        is("led_refund 3.00 available", 600, -1)
    );

    // Only the rest can enter a debt, and only it can be refused, both parts with it.
    let spent = [&split[..], &[entry("led_x", "debit", "8.00", json!({}))]].concat();
    let owing = format!("{parts}, enter -0.96");
    assert_eq!(told(&spent, &refund(300)), is(&owing, -96, 0));
    let strict = Posting {
        overdraw: false,
        ..refund(300)
    };
    assert_eq!(told(&spent, &strict), Err(Stop::Poison));
    assert_eq!(told(&split, &strict), is(parts, 704, 0));
    let covered = Posting {
        overdraw: false,
        ..refund(1003)
    };
    assert_eq!(
        told(std::slice::from_ref(&sale), &covered),
        is("led_refund 10.03 pending", 0, 1)
    );

    // A refund that is there is not posted again, whole or in parts, and no other entry may
    // have the pending part's name.
    let again = [&split[..], &[waits("led_refund", "1.00")]].concat();
    assert_eq!(told(&again, &refund(300)), is("", 900, 4));
    let named = [&split[..], &[waits("led_refund_pending", "0.50")]].concat();
    assert_eq!(told(&named, &refund(300)), Err(Stop::Poison));

    // Another order of the same payment pays nothing.
    let other = entry(
        "led_c",
        "credit",
        "5.00",
        json!({ "fundsStatus": "pending", "orderId": "ord_2", "paymentId": "pay_1" }),
    );
    let sold = of_sale("led_a", "sale", "10.00", "available");
    assert_eq!(
        told(&[sold, other], &refund(300)),
        is("led_refund 3.00 available", 700, 500)
    );
}

/// What has been refunded of a sale while both are pending is never available.
#[test]
fn a_sale_is_made_available_with_the_refunds_pending_against_it() {
    let at = json!(AT);
    let clear = |history: &[(&'static str, Value)], id: &str| {
        let mut wallet = fold(&[&[opened("usd")], history].concat()).unwrap();
        let events = wallet.clear(id, Some(&at))?;
        wallet.record(&events).unwrap();
        let line = |(kind, data): &(&str, Value)| {
            let text = |name: &str| data.get(name).and_then(Value::as_str).unwrap_or("-");
            match *kind {
                wallet::AVAILABLE => format!(
                    "{} {} {}",
                    text("ledgerEntryId"),
                    text("amount"),
                    text("direction")
                ),
                wallet::ENTERED => format!("enter {}", text("balanceAmount")),
                wallet::RECOVERED => format!("recover {}", text("balanceAmount")),
                other => other.into(),
            }
        };
        let lines: Vec<_> = events.iter().map(line).collect();
        Ok::<_, Stop>((lines.join(", "), wallet.available(), wallet.pending()))
    };
    let told = |line: &str, available: i64, pending: i64| Ok((line.to_owned(), available, pending));

    let sale = of_sale("led_a", "sale", "9.00", "pending");
    let rebate = of_sale("led_b", "rebate", "1.04", "pending");
    let first = of_sale("led_p", "refund", "4.50", "pending");
    let second = of_sale("led_q", "refund", "5.00", "pending");
    let whole = [first.clone(), rebate.clone(), second, sale.clone()];
    for due in ["led_a", "led_b"] {
        assert_eq!(
            clear(&whole, due),
            told(
                "led_b 1.04 -, led_a 9.00 -, led_p 4.50 debit, led_q 5.00 debit",
                54,
                0
            )
        );
    }
    // A refund says what it takes, not that it can be made available.
    assert_eq!(clear(&whole, "led_p"), Err(Stop::Poison));
    // What is available already is not told again.
    let rest = [
        of_sale("led_b", "rebate", "1.04", "available"),
        first.clone(),
        sale.clone(),
    ];
    assert_eq!(
        clear(&rest, "led_a"),
        told("led_a 9.00 -, led_p 4.50 debit", 554, 0)
    );
    assert_eq!(clear(&rest, "led_b"), told("", 104, 450));

    // The wallet stands as the whole of it leaves it.
    let entered = (wallet::ENTERED, json!({ "enteredAt": AT }));
    for (debt, line, available) in [
        ("5.00", "", -50),
        ("4.50", ", recover 0.00", 0),
        ("4.49", ", recover 0.01", 1),
    ] {
        let owed = entry("led_d", "debit", debt, json!({}));
        let history = [owed, entered.clone(), sale.clone(), first.clone()];
        let line = format!("led_a 9.00 -, led_p 4.50 debit{line}");
        assert_eq!(
            clear(&history, "led_a"),
            told(&line, available, 0),
            "{debt}"
        );
    }
    let small = [of_sale("led_a", "sale", "4.00", "pending"), first.clone()];
    assert_eq!(
        clear(&small, "led_a"),
        told("led_a 4.00 -, led_p 4.50 debit, enter -0.50", -50, 0)
    );

    // Only refunds of the same order and payment go with it, and only with a sale or a rebate.
    let pending = |id: &str, direction: &str, extra: Value| {
        let base = json!({ "kind": "refund", "fundsStatus": "pending", "orderId": "ord_1", "paymentId": "pay_1" });
        entry(id, direction, "4.50", with(base, extra))
    };
    for other in [
        json!({ "orderId": "ord_2" }),
        json!({ "paymentId": "pay_2" }),
        json!({ "orderId": null }),
        json!({ "kind": "adjustment" }),
    ] {
        let history = [sale.clone(), pending("led_p", "debit", other.clone())];
        assert_eq!(
            clear(&history, "led_a"),
            told("led_a 9.00 -", 900, -450),
            "{other}"
        );
    }
    for nobody in [Value::Null, json!("")] {
        let none = json!({ "kind": "sale", "orderId": nobody });
        let history = [
            pending("led_s", "credit", none.clone()),
            pending("led_p", "debit", with(none, json!({ "kind": "refund" }))),
        ];
        assert_eq!(clear(&history, "led_s"), told("led_s 4.50 -", 450, -450));
    }
    let given = pending("led_g", "credit", json!({ "kind": "adjustment" }));
    assert_eq!(
        clear(&[sale, given, first], "led_g"),
        told("led_g 4.50 -", 450, 450)
    );
}

/// The fact says which way its amount goes. One that does not is of a credit, whatever it names.
#[test]
fn a_fact_of_a_debit_takes_its_amount_from_what_is_available() {
    let history = |direction: Value, amount: &str| {
        let data = json!({ "ledgerEntryId": "led_p", "amount": amount, "availableAt": AT, "direction": direction });
        let refund = of_sale("led_p", "refund", "3.00", "pending");
        fold(&[opened("usd"), refund, (wallet::AVAILABLE, data)])
            .map(|wallet| (wallet.available(), wallet.pending()))
    };
    assert_eq!(history(json!("debit"), "3.00"), Ok((-300, 0)));
    for direction in [Value::Null, json!("credit"), json!("Debit"), json!(1)] {
        assert_eq!(
            history(direction.clone(), "3.00"),
            Ok((300, -600)),
            "{direction}"
        );
    }
    for direction in [Value::Null, json!("debit")] {
        for amount in ["3.001", "-3.00", "--3.00", " 3.00"] {
            assert_eq!(
                history(direction.clone(), amount),
                Err(Stop::Poison),
                "{amount}"
            );
        }
    }
}

#[test]
fn a_hold_is_released_once() {
    let at = json!(AT);
    let hold = |id: &str| json!({ "accountId": "acc_s", "holdId": id, "paymentId": "pay_1", "amount": "20.00" });
    let placed = |id: &str| (wallet::HOLD_PLACED, hold(id));
    let release = |history: &[(&str, Value)]| {
        let wallet = fold(history)?;
        wallet.release("hold_1", "payment-captured", Some(&at))
    };
    let said = json!({ "reason": "payment-captured", "releasedAt": AT });
    let released = (wallet::HOLD_RELEASED, with(hold("hold_1"), said));
    let mut history = vec![opened("usd"), placed("hold_2"), placed("hold_1")];
    assert_eq!(release(&history), Ok(vec![released.clone()]));
    history.push(released);
    assert_eq!(release(&history), Ok(vec![]));
    // One nobody placed, and one retired before it was.
    assert_eq!(release(&[opened("usd")]), Ok(vec![]));
    let retired = (wallet::HOLD_RETIRED, hold("hold_1"));
    assert_eq!(release(&[opened("usd"), retired]), Ok(vec![]));
    assert_eq!(release(&[]), Err(Stop::Poison));
    // One placed without its payment is released without it.
    let paid_by = |payment: Value| with(hold("hold_1"), json!({ "paymentId": payment }));
    let placed_by = |payment: Value| (wallet::HOLD_PLACED, paid_by(payment));
    let nameless = release(&[opened("usd"), placed_by(Value::Null)]).unwrap();
    assert_eq!(nameless[0].1["paymentId"], Value::Null);
    assert_eq!(
        release(&[opened("usd"), placed_by(json!(7))]),
        Err(Stop::Data)
    );
    let held = fold(&[opened("usd"), placed("hold_1")]).unwrap();
    let never = held.release("hold_1", "payment-failed", None);
    assert_eq!(never, Err(Stop::Poison));
}

const CREDIT_HOLD: &str = "hold_balance_credit_pay_1";

/// The hold on the credit `pay_1` uses, as its wallet records it.
fn credit_hold(extra: Value) -> (&'static str, Value) {
    let data = json!({
        "accountId": "acc_s", "holdId": CREDIT_HOLD, "paymentId": "pay_1", "amount": "20.00",
        "currencyCode": "usd", "placedAt": "2026-12-01T09:00:00+02:00", "expiresAt": null,
    });
    (wallet::HOLD_PLACED, with(data, extra))
}

#[test]
fn the_hold_of_a_payment_never_made_is_released_or_can_no_longer_be_placed() {
    let at = json!(AT);
    let retire = |history: &[(&str, Value)], account: &str| {
        fold(history)?.retire(account, "pay_1", "payment-cancelled", Some(&at))
    };
    let retired = (
        wallet::HOLD_RETIRED,
        json!({
            "accountId": "acc_s", "holdId": CREDIT_HOLD, "paymentId": "pay_1",
            "currencyCode": "usd", "reason": "payment-cancelled", "retiredAt": AT,
        }),
    );
    let released = |payment: Value| {
        let data = json!({
            "accountId": "acc_s", "holdId": CREDIT_HOLD, "paymentId": payment, "amount": "20.00",
            "reason": "payment-cancelled", "releasedAt": AT,
        });
        (wallet::HOLD_RELEASED, data)
    };
    let empty = [opened("usd")];
    assert_eq!(retire(&empty, "acc_s"), Ok(vec![retired.clone()]));
    let held = [opened("usd"), credit_hold(json!({}))];
    let given_back = released(json!("pay_1"));
    assert_eq!(retire(&held, "acc_s"), Ok(vec![given_back.clone()]));
    // One placed without its payment is this payment's by its id.
    let nameless = [opened("usd"), credit_hold(json!({ "paymentId": null }))];
    assert_eq!(retire(&nameless, "acc_s"), Ok(vec![released(Value::Null)]));
    // Either happens once.
    for history in [
        vec![opened("usd"), retired],
        [held.to_vec(), vec![given_back]].concat(),
    ] {
        assert_eq!(retire(&history, "acc_s"), Ok(vec![]), "{history:?}");
    }
    let others = [opened("usd"), credit_hold(json!({ "paymentId": "pay_2" }))];
    for (history, account) in [
        (vec![], "acc_s"),
        (empty.to_vec(), "acc_t"),
        (others.to_vec(), "acc_s"),
    ] {
        assert_eq!(retire(&history, account), Err(Stop::Poison), "{history:?}");
    }
    let never = fold(&empty)
        .unwrap()
        .retire("acc_s", "pay_1", "payment-cancelled", None);
    assert_eq!(never, Err(Stop::Poison));
    // The id and the time a hold lasts are the aggregate's.
    assert!(DOMAIN.contains(r#"return `hold_balance_credit_${paymentId}`;"#));
    assert!(DOMAIN.contains("const DEFAULT_SPEND_HOLD_TTL_MS = 72 * 60 * 60 * 1000;"));
}

#[test]
fn a_hold_without_an_expiry_gets_the_one_it_would_have_had() {
    let at = json!(AT);
    let expire = |history: &[(&str, Value)]| fold(history)?.set_expiry(CREDIT_HOLD, Some(&at));
    let set = (
        wallet::HOLD_EXPIRY_SET,
        json!({
            "accountId": "acc_s", "holdId": CREDIT_HOLD,
            "expiresAt": "2026-12-04T07:00:00.000Z", "setAt": AT,
        }),
    );
    let held = vec![opened("usd"), credit_hold(json!({}))];
    assert_eq!(expire(&held), Ok(vec![set.clone()]));
    let released = json!({ "holdId": CREDIT_HOLD, "amount": "20.00" });
    let mut unsaid = credit_hold(json!({}));
    unsaid.1 = without(unsaid.1, "expiresAt");
    for history in [
        [held.clone(), vec![set]].concat(),
        [held, vec![(wallet::HOLD_RELEASED, released)]].concat(),
        vec![opened("usd"), credit_hold(json!({ "expiresAt": AT }))],
        vec![opened("usd"), unsaid],
        vec![opened("usd")],
    ] {
        assert_eq!(expire(&history), Ok(vec![]), "{history:?}");
    }
    let placed = |at: Value| vec![opened("usd"), credit_hold(json!({ "placedAt": at }))];
    assert_eq!(expire(&placed(Value::Null)), Err(Stop::Poison));
    assert_eq!(expire(&placed(json!("December 1, 2026"))), Err(Stop::Time));
    assert_eq!(expire(&[]), Err(Stop::Poison));
}

//! The leased Settlement wallet replay pass, its replay-only recovery and the
//! operator's blocked-stream retry. No bootstrap, wake, readiness or serving
//! change. Each stored wallet or Wallet Adjustment fact becomes the statements of
//! the incumbent `buildWalletProjectionHandlers` and
//! `buildWalletAdjustmentProjectionHandlers`, and a posted or reversed adjustment
//! enqueues its account's notice. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use chase_sets_settlement_fulfillment_source_runner::wallet;
use chase_sets_settlement_payout_runner as payout;
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod notice;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod sql;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "settlement.settlement-wallet-projection";
pub const PROJECTION: &str = "settlement-wallet-projection";
pub const CHECKPOINT: &str = "settlement-wallet-projection:settlement:v1";
pub const LEASE: &str = "projection-group:settlement.settlement-wallet-projection";
pub const APPROVED: &str = "settlement.wallet-adjustment.approved";
/// The first of two approvals. The adjustment still waits for the other one.
pub const FIRST_APPROVED: &str = "settlement.wallet-adjustment.first-approval-recorded.v1";
pub const POSTED: &str = "settlement.wallet-adjustment.posted";
pub const REJECTED: &str = "settlement.wallet-adjustment.rejected";
pub const REQUESTED: &str = "settlement.wallet-adjustment.requested";
pub const REVERSED: &str = "settlement.wallet-adjustment.reversed";
pub const ENTRY_AVAILABLE: &str = "settlement.wallet.ledger-entry-available-recorded";
pub const ENTRY_POSTED: &str = "settlement.wallet.ledger-entry-posted";
pub const COLLECTIONS_OPENED: &str = "settlement.wallet.negative-balance-collections-opened";
pub const NEGATIVE_ENTERED: &str = "settlement.wallet.negative-balance-entered";
pub const NEGATIVE_RECOVERED: &str = "settlement.wallet.negative-balance-recovered";
pub const OPENED: &str = "settlement.wallet.opened";
pub const CLAWED_BACK: &str = "settlement.wallet.prepaid-clawed-back.v1";
pub const DISPUTE_LOST: &str = "settlement.wallet.prepaid-dispute-lost-recorded.v1";
pub const FUNDED: &str = "settlement.wallet.prepaid-funded.v1";
pub const REFUND_COMMITTED: &str = "settlement.wallet.prepaid-refund-committed.v1";
pub const REFUND_EXCEPTION: &str = "settlement.wallet.prepaid-refund-exception-recorded.v1";
pub const REFUND_FAILURE: &str = "settlement.wallet.prepaid-refund-failure-credited.v1";
pub const REFUND_RELEASED: &str = "settlement.wallet.prepaid-refund-released.v1";
pub const REFUND_RESERVED: &str = "settlement.wallet.prepaid-refund-reserved.v1";
pub const HOLD_EXPIRY: &str = "settlement.wallet.spend-hold-expiry-set.v1";
pub const HOLD_PLACED: &str = "settlement.wallet.spend-hold-placed";
pub const HOLD_RELEASED: &str = "settlement.wallet.spend-hold-released";
pub const HOLD_RETIRED: &str = "settlement.wallet.spend-hold-retired.v1";
/// The receipt is read from the wallet's stream. It changes no page.
pub const PROOF_CREDIT: &str = "settlement.wallet.staging-proof-credit-posted";
/// The worker graph's order (the handler keys sorted), which the event page binds.
pub const EVENT_TYPES: [&str; 25] = [
    APPROVED,
    FIRST_APPROVED,
    POSTED,
    REJECTED,
    REQUESTED,
    REVERSED,
    ENTRY_AVAILABLE,
    ENTRY_POSTED,
    COLLECTIONS_OPENED,
    NEGATIVE_ENTERED,
    NEGATIVE_RECOVERED,
    OPENED,
    CLAWED_BACK,
    DISPUTE_LOST,
    FUNDED,
    REFUND_COMMITTED,
    REFUND_EXCEPTION,
    REFUND_FAILURE,
    REFUND_RELEASED,
    REFUND_RESERVED,
    HOLD_EXPIRY,
    HOLD_PLACED,
    HOLD_RELEASED,
    HOLD_RETIRED,
    PROOF_CREDIT,
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["settlement."];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "settlement",
    target: "settlement",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "settlement wallet mutation rejected",
    interrupted: "settlement wallet transaction interrupted",
};

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
    /// The fact's own row is its receipt: when the statement changes no row, the
    /// fact was applied before and the statements after this one do not run.
    pub once: bool,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream.
    Poison(&'static str),
    /// A value the incumbent writes in a form this port does not build: an array
    /// or object bound directly, or a notice in another currency. The group
    /// stalls until an operator hands it back to the incumbent.
    Unrendered(&'static str),
}

type Data = Map<String, Value>;
type Binds = Vec<Option<String>>;

/// The incumbent's writes for a stored fact, in its order. A posted or reversed
/// adjustment's one statement returns the row its notice is written from (see
/// [`notice`]).
pub fn plan(row: &Fact) -> Result<Vec<Statement>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) || kind == PROOF_CREDIT {
        return Ok(Vec::new());
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let one = |sql, names: &[&'static str]| Ok(vec![write(sql, members(data, names)?)]);
    match kind {
        OPENED => one(sql::OPENED, &["accountId", "currencyCode", "openedAt"]),
        ENTRY_POSTED => entry(data),
        ENTRY_AVAILABLE => Ok(vec![
            Statement {
                once: true,
                ..write(
                    sql::ENTRY_AVAILABLE,
                    members(data, &["ledgerEntryId", "availableAt"])?,
                )
            },
            write(
                sql::RELEASE_PENDING,
                vec![
                    member(data, "accountId")?,
                    // A debit takes its amount from the available balance.
                    match data.get("direction").and_then(Value::as_str) {
                        Some("debit") => Some(format!("-{}", template(data, "amount")?)),
                        _ => member(data, "amount")?,
                    },
                    member(data, "availableAt")?,
                ],
            ),
        ]),
        NEGATIVE_ENTERED => one(sql::NEGATIVE, &["accountId", "enteredAt"]),
        COLLECTIONS_OPENED => one(
            sql::COLLECTIONS,
            &["accountId", "negativeSince", "openedAt"],
        ),
        NEGATIVE_RECOVERED => one(sql::RECOVERED, &["accountId", "recoveredAt"]),
        HOLD_PLACED => {
            let names = [
                "holdId",
                "accountId",
                "paymentId",
                "amount",
                "currencyCode",
                "placedAt",
                "expiresAt",
            ];
            let mut values = members(data, &names)?;
            values.push(Some(money(prepaid(data)?)?));
            Ok(vec![write(sql::HOLD, values)])
        }
        HOLD_RELEASED => one(sql::HOLD_RELEASED, &["holdId", "reason", "releasedAt"]),
        HOLD_RETIRED => one(
            sql::HOLD_RETIRED,
            &[
                "holdId",
                "accountId",
                "paymentId",
                "currencyCode",
                "retiredAt",
                "reason",
            ],
        ),
        HOLD_EXPIRY => one(
            sql::HOLD_EXPIRY,
            &["holdId", "accountId", "expiresAt", "setAt"],
        ),
        FUNDED => {
            let amount = member(data, "requestedAmount")?;
            let what = ("wallet-funding", "credit", "Funds added by card");
            movement(data, what, amount, "capturedAt")
        }
        REFUND_FAILURE => {
            let amount = member(data, "amount")?;
            let what = (
                "wallet-funding-refund-failure",
                "credit",
                "Refund to card did not go through",
            );
            movement(data, what, amount, "creditedAt")
        }
        REFUND_COMMITTED => {
            let ended = ("refund-reservation", "reservationId", "committed");
            let what = (
                "wallet-funding-refund",
                "debit",
                "Added funds refunded to card",
            );
            let mut statements = vec![close(data, ended, "committedAt")?];
            let amount = member(data, "amount")?;
            statements.extend(movement(data, what, amount, "committedAt")?);
            Ok(statements)
        }
        REFUND_RELEASED => {
            let ended = ("refund-reservation", "reservationId", "released");
            Ok(vec![close(data, ended, "releasedAt")?])
        }
        CLAWED_BACK => {
            let cents = prepaid(data)?;
            let ended = ("dispute", "disputeId", "applied");
            let mut statements = vec![close(data, ended, "appliedAt")?];
            // What a lost dispute took from available balance is its own ledger entry.
            if cents > 0 {
                let what = (
                    "wallet-funding-clawback",
                    "debit",
                    "Added funds taken back after a lost card dispute",
                );
                let amount = Some(money(cents)?);
                statements.extend(movement(data, what, amount, "appliedAt")?);
            }
            Ok(statements)
        }
        REFUND_RESERVED => open(
            data,
            ("refund-reservation", member(data, "reservationId")?),
            [member(data, "refundId")?, member(data, "amount")?, None],
            ("active", None, "reservedAt"),
        ),
        REFUND_EXCEPTION => {
            // One wallet records an exception once per reservation, fact and reason.
            let id = format!(
                "{}:{}:{}",
                template(data, "reservationId")?,
                template(data, "factId")?,
                template(data, "reason")?
            );
            open(
                data,
                ("refund-exception", Some(id)),
                [member(data, "refundId")?, member(data, "amount")?, None],
                ("open", member(data, "reason")?, "recordedAt"),
            )
        }
        DISPUTE_LOST => open(
            data,
            ("dispute", member(data, "disputeId")?),
            [
                None,
                member(data, "disputeAmount")?,
                member(data, "disputeFeeAmount")?,
            ],
            ("pending", None, "recordedAt"),
        ),
        REQUESTED => requested(data),
        FIRST_APPROVED => first_approved(data),
        APPROVED => approved(data),
        REJECTED => one(
            sql::REJECTED_PAGE,
            &[
                "adjustmentId",
                "rejectedBy",
                "rejectedAt",
                "rejectionReason",
            ],
        ),
        POSTED => one(
            sql::POSTED_PAGE,
            &[
                "adjustmentId",
                "ledgerEntryId",
                "postedAt",
                "availableBalanceBefore",
                "availableBalanceAfter",
            ],
        ),
        REVERSED => one(
            sql::REVERSED_PAGE,
            &["adjustmentId", "reversalAdjustmentId", "reversedAt"],
        ),
        _ => Ok(Vec::new()),
    }
}

/// A ledger entry. The part of it that came from, or went back to, Prepaid Balance
/// moves only that balance.
fn entry(data: &Data) -> Result<Vec<Statement>, Stop> {
    let prepaid = prepaid(data)?;
    let moved = money(cents(data.get("amount"), "amount")? - prepaid)?;
    let is = |name: &str, text: &str| data.get(name).and_then(Value::as_str) == Some(text);
    let credit = is("direction", "credit");
    let signed = if credit {
        moved.clone()
    } else {
        format!("-{moved}")
    };
    let when = |is: bool, amount: &str| Some(if is { amount } else { ZERO }.to_owned());
    let names = [
        "ledgerEntryId",
        "accountId",
        "kind",
        "direction",
        "amount",
        "currencyCode",
        "fundsStatus",
        "orderId",
        "paymentId",
        "payoutId",
        "description",
        "postedAt",
    ];
    let mut values = members(data, &names)?;
    values.push(Some(money(prepaid)?));
    Ok(vec![
        Statement {
            once: true,
            ..write(sql::ENTRY, values)
        },
        write(
            sql::MOVE_BALANCES,
            vec![
                member(data, "accountId")?,
                when(is("fundsStatus", "pending"), &signed),
                when(is("fundsStatus", "available"), &signed),
                when(credit, &moved),
                when(is("direction", "debit"), &moved),
                member(data, "postedAt")?,
                Some(money(if credit { prepaid } else { -prepaid })?),
            ],
        ),
    ])
}

/// `projectPrepaidMovement`: a movement of Prepaid Balance that touched no other
/// balance, as its kind, direction and description.
fn movement(
    data: &Data,
    (kind, direction, description): (&str, &str, &str),
    amount: Option<String>,
    at: &'static str,
) -> Result<Vec<Statement>, Stop> {
    let account = member(data, "accountId")?;
    let at = member(data, at)?;
    let own = |text: &str| Some(text.to_owned());
    // An amount that is not there is refused by the ledger row before this one.
    let signed = match direction {
        "credit" => amount.clone(),
        _ => amount.as_ref().map(|amount| format!("-{amount}")),
    };
    Ok(vec![
        Statement {
            once: true,
            ..write(
                sql::MOVEMENT,
                vec![
                    member(data, "ledgerEntryId")?,
                    account.clone(),
                    own(kind),
                    own(direction),
                    amount,
                    member(data, "currencyCode")?,
                    own(description),
                    at.clone(),
                ],
            )
        },
        write(sql::MOVE_PREPAID, vec![account, signed, at]),
    ])
}

/// `openPrepaidItem`: a kind and id, the refund, amount and fee, and the status,
/// reason and time it opened with.
fn open(
    data: &Data,
    (kind, id): (&str, Option<String>),
    [refund, amount, fee]: [Option<String>; 3],
    (status, reason, at): (&str, Option<String>, &'static str),
) -> Result<Vec<Statement>, Stop> {
    Ok(vec![write(
        sql::OPEN_ITEM,
        vec![
            member(data, "accountId")?,
            Some(kind.to_owned()),
            id,
            member(data, "fundingId")?,
            refund,
            amount,
            fee,
            Some(status.to_owned()),
            reason,
            member(data, at)?,
        ],
    )])
}

/// `closePrepaidItem`: a kind, the member that names it and how it ended.
fn close(
    data: &Data,
    (kind, id, status): (&str, &'static str, &str),
    at: &'static str,
) -> Result<Statement, Stop> {
    Ok(write(
        sql::CLOSE_ITEM,
        vec![
            member(data, "accountId")?,
            Some(kind.to_owned()),
            member(data, id)?,
            Some(status.to_owned()),
            member(data, at)?,
        ],
    ))
}

fn requested(data: &Data) -> Result<Vec<Statement>, Stop> {
    let mut values = members(data, &["adjustmentId", "targetAccountId"])?;
    // The incumbent retries a reference another adjustment holds with ten and then
    // twelve characters, in a transaction PostgreSQL has already aborted: the
    // stream is quarantined on both sides, and this port never retries.
    values.push(match data.get("adjustmentId") {
        Some(Value::String(id)) => Some(payout::display_reference(id)),
        _ => member(data, "adjustmentId")?,
    });
    let names = [
        "direction",
        "amount",
        "currencyCode",
        "reasonCode",
        "explanation",
    ];
    values.extend(members(data, &names)?);
    values.push(Some(list(data, "evidenceReferences")));
    let names = [
        "reversalOfAdjustmentId",
        "requestedBy",
        "requestedAt",
        "selfBenefiting",
    ];
    values.extend(members(data, &names)?);
    Ok(vec![write(sql::REQUESTED_PAGE, values)])
}

/// The page keeps its status. The approval that follows writes the same columns again.
fn first_approved(data: &Data) -> Result<Vec<Statement>, Stop> {
    let limits = controls(data)?;
    let mut values = members(data, &["adjustmentId", "approvedBy", "approvedAt"])?;
    // `JSON.stringify` of the member itself: undefined when it is missing.
    values.push(data.get("elevationReasons").map(js::stringify));
    let names = [
        "createsOrIncreasesNegativeBalance",
        "reversalAfterFundsSettled",
    ];
    values.extend(members(data, &names)?);
    values.extend(limits);
    Ok(vec![write(sql::FIRST_APPROVED_PAGE, values)])
}

fn approved(data: &Data) -> Result<Vec<Statement>, Stop> {
    let limits = controls(data)?;
    let names = [
        "adjustmentId",
        "approvedBy",
        "approvedAt",
        "elevationRequired",
    ];
    let mut values = members(data, &names)?;
    values.push(Some(list(data, "elevationReasons")));
    let names = [
        "elevationApprovedBy",
        "createsOrIncreasesNegativeBalance",
        "reversalAfterFundsSettled",
    ];
    values.extend(members(data, &names)?);
    values.extend(limits);
    Ok(vec![write(sql::APPROVED_PAGE, values)])
}

/// The limits an approval was given under. Reading a member of an absent `controls`
/// throws, whatever else the fact holds; one of a text or a number is undefined.
fn controls(data: &Data) -> Result<Binds, Stop> {
    let controls = match data.get("controls") {
        None | Some(Value::Null) => return Err(Stop::Poison("controls")),
        Some(controls) => controls,
    };
    [
        "highValueCreditThresholdAmount",
        "highValueDebitThresholdAmount",
        "recentAuthMaxAgeMinutes",
    ]
    .into_iter()
    .map(|name| bind(controls.get(name), name))
    .collect()
}

fn write(sql: &'static str, values: Binds) -> Statement {
    Statement {
        sql,
        values,
        once: false,
    }
}

/// `JSON.stringify(data[name] ?? [])`, bound as jsonb, which keeps no member order.
fn list(data: &Data, name: &str) -> String {
    match data.get(name) {
        None | Some(Value::Null) => "[]".to_owned(),
        Some(value) => js::stringify(value),
    }
}

fn members(data: &Data, names: &[&'static str]) -> Result<Binds, Stop> {
    names.iter().map(|name| member(data, name)).collect()
}

fn member(data: &Data, name: &'static str) -> Result<Option<String>, Stop> {
    bind(data.get(name), name)
}

/// node-postgres's `prepareValue` for a payload member.
fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    payout::bind(value, name).map_err(|_| Stop::Unrendered(name))
}

/// A template literal's substitution of a member.
fn template(data: &Data, name: &'static str) -> Result<String, Stop> {
    let text = member(data, name)?;
    let missing = if data.contains_key(name) {
        "null"
    } else {
        "undefined"
    };
    Ok(text.unwrap_or_else(|| missing.to_owned()))
}

const ZERO: &str = "0.00";

/// `signedMoneyToCents`, which throws on anything but an amount.
fn cents(value: Option<&Value>, name: &'static str) -> Result<i64, Stop> {
    let cents = value.and_then(Value::as_str).and_then(wallet::signed_cents);
    cents.ok_or(Stop::Poison(name))
}

/// `centsToSignedMoneyAmount`, which refuses more than `MONEY_AMOUNT_MAX_CENTS`.
fn money(cents: i64) -> Result<String, Stop> {
    let text = wallet::amount(cents.abs()).map_err(|_| Stop::Poison("amount"))?;
    Ok(if cents < 0 { format!("-{text}") } else { text })
}

/// `sumPrepaidPortions`. Reducing anything but a list throws.
fn prepaid(data: &Data) -> Result<i64, Stop> {
    const NAME: &str = "prepaidPortions";
    let portions = match data.get(NAME) {
        None | Some(Value::Null) => return Ok(0),
        Some(portions) => portions.as_array().ok_or(Stop::Poison(NAME))?,
    };
    portions.iter().try_fold(0, |total, portion| {
        let total = total + cents(portion.get("amount"), NAME)?;
        money(total).map(|_| total)
    })
}

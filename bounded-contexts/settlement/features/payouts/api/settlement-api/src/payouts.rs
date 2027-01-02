//! An account's payouts: `payouts/read-model/queries.ts`, `payouts/read-model/payout-summary.ts` and
//! the reads of `payouts/api/payout-request-lifecycle.ts`.

use crate::{
    Stop, count, milliseconds, not_found, objects, one,
    readiness::{DAY, Readiness},
    seller, wallet,
};
use chase_sets_api_mounts::{Failed, Page, money};
use chase_sets_event_store::{DbError, Pool, Row, Session, Type, column, now};
use chase_sets_projection_runner::{js, time};
use chase_sets_settlement_payout_policy_windows::Policy;
use serde_json::{Value, json};

/// A payout as it is stored. `seller::payout` is what its seller reads of it.
macro_rules! payout {
    () => {
        object!(
            payout_id,
            account_id,
            amount text,
            requested_amount text,
            fee_amount text,
            net_amount text,
            currency_code,
            destination_reference,
            note,
            display_reference,
            status,
            provider_transfer_reference,
            provider_payout_reference,
            provider_status,
            provider_failure_code,
            provider_failure_message,
            requested_at time,
            updated_at time,
            sent_at time,
            completed_at time,
            failed_at time,
            failure_reason,
            last_provider_event_at time,
            last_reconciled_at time,
            retry_count,
            next_retry_at time,
            retry_reason,
        )
    };
}
pub(crate) use payout;

const PAGE: &str = concat!(
    "SELECT ",
    payout!(),
    " FROM settlement_payout_pages WHERE account_id = $1 ORDER BY updated_at DESC, payout_id DESC LIMIT $2 OFFSET $3"
);

const COUNT: &str = "SELECT COUNT(*) FROM settlement_payout_pages WHERE account_id = $1";

const ONE: &str = concat!(
    "SELECT ",
    payout!(),
    " FROM settlement_payout_pages WHERE payout_id = $1 AND account_id = $2"
);

/// `PAYOUT_SUMMARY_HARD_CAP`
const MOST: usize = 250;

const OPEN_COUNT: &str = "SELECT COUNT(*) FROM settlement_payout_pages WHERE account_id = $1 AND status IN ('requested', 'in-transit', 'failed')";

/// A payout that has not arrived. The last column is whether the wallet holds nothing of it any
/// more, and the one before when a failed payout stops pausing new requests.
const OPEN: &str = concat!(
    "SELECT payout_id, account_id, status, requested_amount::text, fee_amount::text, net_amount::text, currency_code, \
        COALESCE(NULLIF(display_reference, ''), payout_id), provider_payout_reference, \
        failure_reason, provider_failure_code, provider_failure_message, ",
    iso!("COALESCE(sent_at, requested_at)"),
    ", ",
    iso!("updated_at"),
    ", ",
    iso!("failed_at"),
    ", ",
    iso!("(updated_at + INTERVAL '7 days')"),
    ", 0 >= (SELECT COALESCE(SUM(CASE entry.direction WHEN 'debit' THEN entry.amount ELSE -entry.amount END), 0) \
            FROM settlement_ledger_entry_pages AS entry WHERE entry.payout_id = payout.payout_id) \
    FROM settlement_payout_pages AS payout \
    WHERE account_id = $1 AND status IN ('requested', 'in-transit', 'failed') \
    ORDER BY updated_at DESC, payout_id DESC LIMIT $2"
);

/// When the pause after the last failed payout ends. Null for an account that is not paused.
const PAUSE: &str = concat!(
    "SELECT ",
    iso!("(MAX(updated_at) + INTERVAL '7 days')"),
    " FROM settlement_payout_pages WHERE account_id = $1 AND status = 'failed' AND updated_at > NOW() - INTERVAL '7 days'"
);

/// What the wallet holds for open support requests, each order's credits less its refund debits, and
/// what it holds for payments not yet taken.
const HELD: &str = "SELECT \
    (SELECT COALESCE(SUM(held.amount), 0)::text FROM ( \
        SELECT GREATEST(SUM(CASE entry.direction WHEN 'credit' THEN entry.amount ELSE -entry.amount END), 0) AS amount FROM settlement_ledger_entry_pages AS entry \
        WHERE entry.account_id = $1 AND entry.funds_status = 'available' \
        AND (entry.direction = 'credit' AND entry.kind IN ('sale', 'rebate') OR entry.direction = 'debit' AND entry.kind = 'refund') \
        AND EXISTS (SELECT 1 FROM settlement_support_holds AS hold WHERE hold.order_id = entry.order_id AND hold.seller_account_id = entry.account_id AND hold.active \
            AND NOT EXISTS (SELECT 1 FROM settlement_support_hold_releases AS release WHERE release.support_request_id = hold.support_request_id) \
            AND NOT EXISTS (SELECT 1 FROM settlement_support_hold_operator_releases AS release WHERE release.support_request_id = hold.support_request_id AND release.hold_stream_version = hold.last_stream_version)) \
        GROUP BY entry.order_id, entry.payment_id, entry.currency_code) AS held), \
    (SELECT COALESCE(SUM(amount - prepaid_amount), 0)::text FROM settlement_wallet_spend_holds WHERE account_id = $1 AND status = 'active')";

const POLICY: &str = "SELECT value, document_id FROM platform_policy_documents \
    WHERE policy_key = $1 AND status = 'active' AND effective_from <= $2::timestamptz AND (effective_until IS NULL OR $2::timestamptz < effective_until) \
    ORDER BY effective_from DESC, updated_at DESC, document_id DESC LIMIT 1";

const ENTRIES: &str = concat!(
    "SELECT json_build_object('occurred_at', ",
    iso!("posted_at"),
    ", 'kind', 'wallet-' || kind, 'label', CASE direction WHEN 'credit' THEN 'Wallet credited' ELSE 'Wallet debited' END, \
        'reference', ledger_entry_id, 'amount', amount::text, 'currency_code', currency_code) \
    FROM settlement_ledger_entry_pages WHERE account_id = $1 AND payout_id = $2 ORDER BY posted_at DESC, ledger_entry_id DESC"
);

const KEYS: &str = concat!(
    "SELECT json_build_object('occurred_at', ",
    iso!("created_at"),
    ", 'kind', operation_kind, 'label', 'Provider operation submitted', \
        'reference', COALESCE(provider_object_reference, operation_key), 'amount', NULL, 'currency_code', NULL) \
    FROM settlement_provider_idempotency_keys WHERE account_id = $1 AND payout_id = $2 ORDER BY created_at DESC, operation_key DESC"
);

/// `GET /payouts/:id`: another account's is not found.
pub async fn single(db: &mut Session, account: &str, payout: &str) -> Result<Value, Stop> {
    let found = told(db, account, payout).await?;
    found.ok_or_else(|| not_found(NO_PAYOUT))
}

/// A payout as its account reads it.
pub async fn told(db: &mut Session, account: &str, payout: &str) -> Result<Option<Value>, DbError> {
    Ok(find(db, account, payout).await?.map(seller::payout))
}

pub const NO_PAYOUT: &str = "Payout not found.";

async fn find(db: &mut Session, account: &str, payout: &str) -> Result<Option<Value>, DbError> {
    one(db, ONE, &[(&payout, Type::TEXT), (&account, Type::TEXT)]).await
}

/// `GET /payouts`: a page of them, and what is open among all of them.
pub async fn all(
    db: &mut Session,
    account: &str,
    page: Page,
    may_request: bool,
) -> Result<Value, DbError> {
    let total = count(db, COUNT, &[(&account, Type::TEXT)]).await?;
    let rows = db
        .query(
            PAGE,
            &[
                (&account, Type::TEXT),
                (&page.limit, Type::INT8),
                (&page.offset, Type::INT8),
            ],
        )
        .await?;
    let items: Vec<_> = objects(&rows)?.into_iter().map(seller::payout).collect();

    let (open, open_total) = opened(db, account).await?;
    let is_complete = is_complete(&open, open_total);

    let wallet = wallet::read(db, account).await?;
    let readiness = crate::readiness::read(db, account).await?;
    let pause = db.query(PAUSE, &[(&account, Type::TEXT)]).await?;
    let paused_until = column(pause.first().ok_or(DbError::Column)?, 0)?;
    let now = milliseconds(&now())?;
    Ok(json!({
        "items": items,
        "total": total,
        "count": items.len(),
        "completeness": if is_complete {
            json!({ "kind": "complete", "total": open_total })
        } else {
            json!({
                "kind": "bounded-incomplete",
                "total": open_total,
                "cap": MOST,
                "reason": "payout-summary-cap-exceeded",
            })
        },
        "next_payout": if is_complete { next(&open)? } else { None },
        "blocked_payouts": if is_complete { blocked(&open, now)? } else { Vec::new() },
        "availability": availability(
            &wallet,
            &readiness,
            may_request,
            &View::Payouts { paused_until },
            now,
        )?,
    }))
}

/// `listPayoutSummaryRows`: the open ones, one more than are told of, and how many there are.
async fn opened(db: &mut Session, account: &str) -> Result<(Vec<Open>, i64), DbError> {
    let total = count(db, OPEN_COUNT, &[(&account, Type::TEXT)]).await?;
    let one_more = MOST as i64 + 1;
    let rows = db
        .query(OPEN, &[(&account, Type::TEXT), (&one_more, Type::INT8)])
        .await?;
    let open: Vec<_> = rows.iter().map(Open::of).collect::<Result<_, _>>()?;
    Ok((open, total))
}

fn is_complete(open: &[Open], total: i64) -> bool {
    total <= MOST as i64 && open.len() <= MOST
}

/// What the seller's attention queue shows of an account's payouts: `blocked_payouts` of the page, the one
/// changed last first. None when there are too many to tell.
pub async fn blocked_at(
    pool: &Pool,
    account: &str,
    now: i64,
) -> Result<Option<Vec<Value>>, Failed> {
    let (open, total) = opened(&mut pool.session().await?, account).await?;
    if is_complete(&open, total) {
        return Ok(Some(blocked(&open, now)?));
    }
    Ok(None)
}

/// What an account may be paid out of. Amounts are in cents.
pub struct Funds {
    pub wallet: Value,
    /// Without what is on hold, and below zero for one that owes.
    pub available: i64,
    /// What is on hold for open support requests.
    pub on_hold: i64,
    /// What is set aside for purchases that are not paid yet.
    pub set_aside: i64,
}

impl Funds {
    fn cents(&self, name: &str) -> Result<i64, DbError> {
        money::stored(self.wallet[name].as_str().unwrap_or_default())
    }

    /// What was earned and is not to be paid out yet.
    pub fn pending(&self) -> Result<i64, DbError> {
        self.cents("pending_balance_amount")
    }

    pub fn is_negative(&self) -> Result<bool, DbError> {
        Ok(self.wallet["negative_balance_status"] != "in-good-standing"
            || self.cents("available_balance_amount")? < 0)
    }
}

/// `loadPayoutQuickAmountContext`
pub async fn funds(db: &mut Session, account: &str) -> Result<Funds, Stop> {
    let wallet = wallet::read(db, account).await?;
    held(db, account, wallet).await
}

/// The same of a wallet that was read before.
pub async fn held(db: &mut Session, account: &str, wallet: Value) -> Result<Funds, Stop> {
    let currency = wallet["currency_code"].as_str().unwrap_or_default();
    if !js::trim(currency).eq_ignore_ascii_case("usd") {
        return Err(Failed("a wallet is not in US dollars".into()).into());
    }
    let rows = db.query(HELD, &[(&account, Type::TEXT)]).await?;
    let held = rows.first().ok_or(DbError::Column)?;
    let on_hold = money::stored(column(held, 0)?)?;
    let set_aside = money::stored(column(held, 1)?)?;
    let mut available = money::stored(wallet["available_balance_amount"].as_str().unwrap_or(""))?;
    for hold in [on_hold, set_aside] {
        available = money::less(available, hold)?;
    }
    Ok(Funds {
        wallet,
        available,
        on_hold,
        set_aside,
    })
}

/// A policy as it is at a time, with the document that says so. One that nobody set is as it was at launch.
pub async fn policy(
    db: &mut Session,
    policy: Policy,
    at: &str,
) -> Result<(Value, Option<String>), Stop> {
    let key = policy.key();
    let rows = db
        .query(POLICY, &[(&key, Type::TEXT), (&at, Type::TEXT)])
        .await?;
    let Some(row) = rows.first() else {
        return Ok((policy.launch(), None));
    };
    let value = policy
        .decode(column(row, 0)?)
        .map_err(|_| Failed(format!("the active {key} policy cannot be read")))?;
    Ok((value, Some(column(row, 1)?)))
}

/// `GET /payouts/quick-amounts`
pub async fn quick_amounts(db: &mut Session, account: &str) -> Result<Value, Stop> {
    let available = funds(db, account).await?.available;
    let (bounds, _) = policy(db, Policy::Bounds, &now()).await?;
    let most = money::stored(bounds["maximumAmount"].as_str().unwrap_or_default())?;
    Ok(json!({
        "currency_code": "usd",
        "minimum_amount": bounds["minimumAmount"],
        "maximum_amount": bounds["maximumAmount"],
        "full_available_amount": money::amount(available.clamp(0, most)),
    }))
}

/// `GET /payouts/:id/timeline`, in the order things happened.
pub async fn timeline(db: &mut Session, account: &str, payout: &str) -> Result<Value, Stop> {
    let found = find(db, account, payout).await?;
    let payout = found.ok_or_else(|| not_found("Payout was not found."))?;
    let id = payout["payout_id"].as_str().unwrap_or_default();
    let of_payout = [(&account as _, Type::TEXT), (&id as _, Type::TEXT)];
    let entries = objects(&db.query(ENTRIES, &of_payout).await?)?;
    let keys = objects(&db.query(KEYS, &of_payout).await?)?;
    Ok(json!({
        "payout_id": payout["payout_id"],
        "account_id": payout["account_id"],
        "items": in_order(&payout, entries, keys),
    }))
}

/// What happened at the same time stays as it is told here.
fn in_order(payout: &Value, entries: Vec<Value>, keys: Vec<Value>) -> Vec<Value> {
    let happened = |at: &str, kind, label, reference, amount: &str| {
        (!payout[at].is_null()).then(|| {
            json!({
                "occurred_at": payout[at],
                "kind": kind,
                "label": label,
                "reference": payout[reference],
                "amount": payout[amount],
                "requested_amount": payout["requested_amount"],
                "fee_amount": payout["fee_amount"],
                "net_amount": payout["net_amount"],
                "currency_code": payout["currency_code"],
            })
        })
    };
    let sent = "provider_payout_reference";
    let mut items: Vec<Value> = happened(
        "requested_at",
        "payout-requested",
        "Payout requested",
        "display_reference",
        "requested_amount",
    )
    .into_iter()
    .chain(entries)
    .chain(keys)
    .chain(happened(
        "sent_at",
        "provider-payout-submitted",
        "Provider payout submitted",
        sent,
        "net_amount",
    ))
    .chain(happened(
        "completed_at",
        "payout-completed",
        "Payout completed",
        sent,
        "net_amount",
    ))
    .chain(happened(
        "failed_at",
        "payout-failed",
        "Payout failed",
        sent,
        "net_amount",
    ))
    .collect();
    items.sort_by(|one, other| {
        let at = |item: &Value| item["occurred_at"].as_str().unwrap_or_default().to_owned();
        at(one).cmp(&at(other))
    });
    items
}

#[derive(Clone, Debug)]
struct Open {
    id: String,
    account: String,
    status: String,
    requested: String,
    fee: String,
    net: String,
    currency: String,
    reference: String,
    provider_reference: Option<String>,
    failure: String,
    /// Since when it is on its way.
    since: String,
    updated_at: String,
    failed_at: Option<String>,
    pause_ends_at: String,
    is_returned: bool,
}

impl Open {
    fn of(row: &Row) -> Result<Self, DbError> {
        Ok(Self {
            id: column(row, 0)?,
            account: column(row, 1)?,
            status: column(row, 2)?,
            requested: column(row, 3)?,
            fee: column(row, 4)?,
            net: column(row, 5)?,
            currency: column(row, 6)?,
            reference: column(row, 7)?,
            provider_reference: column(row, 8)?,
            failure: failure(column(row, 9)?, column(row, 10)?, column(row, 11)?),
            since: column(row, 12)?,
            updated_at: column(row, 13)?,
            failed_at: column(row, 14)?,
            pause_ends_at: column(row, 15)?,
            is_returned: column(row, 16)?,
        })
    }
}

/// `failedReason`: the `block_reason` of a payout, were it a failed one.
fn failure(reason: Option<&str>, code: Option<&str>, message: Option<&str>) -> String {
    let told = seller::reason(reason, code, message);
    told.unwrap_or("recent-payout-failure").to_owned()
}

/// `estimatedPayoutArrivalAt`: three weekdays later at the same time of day, all in UTC.
fn arrival(since: i64) -> i64 {
    let mut at = since;
    let mut left = 3;
    while left > 0 {
        at += DAY;
        // The first day of 1970 was a Thursday.
        let weekday = (at.div_euclid(DAY) + 4).rem_euclid(7);
        if !matches!(weekday, 0 | 6) {
            left -= 1;
        }
    }
    at
}

/// `selectNextPayoutSummary`: the one expected first.
fn next(open: &[Open]) -> Result<Option<Value>, DbError> {
    let mut expected = Vec::new();
    for payout in open.iter().filter(|payout| payout.status != "failed") {
        expected.push((arrival(milliseconds(&payout.since)?), &payout.id, payout));
    }
    let first = expected.into_iter().min_by_key(|(at, id, _)| (*at, *id));
    Ok(first.map(|(at, _, payout)| {
        json!({
            "payout_id": payout.id,
            "amount": payout.net,
            "requested_amount": payout.requested,
            "fee_amount": payout.fee,
            "currency_code": payout.currency,
            "estimated_arrival_at": time::iso(at),
        })
    }))
}

/// `selectBlockedPayoutSummaryRows`
fn blocked(open: &[Open], now: i64) -> Result<Vec<Value>, DbError> {
    let mut found = Vec::new();
    for payout in open {
        let is_stale = now - milliseconds(&payout.updated_at)? >= 15 * 60_000;
        let has_reference = payout
            .provider_reference
            .as_ref()
            .is_some_and(|reference| !reference.is_empty());
        let (reason, kind, action, observed_at) = match payout.status.as_str() {
            // Nothing is left of it for the seller.
            "failed" if payout.is_returned && now >= milliseconds(&payout.pause_ends_at)? => {
                continue;
            }
            "failed" => (
                payout.failure.as_str(),
                "failed",
                "retry",
                payout.failed_at.as_ref().unwrap_or(&payout.updated_at),
            ),
            "requested" if is_stale => (
                "payout-reconciliation-required",
                "stale-requested",
                "run-reconciliation",
                &payout.updated_at,
            ),
            "in-transit" if !has_reference => (
                "payout-reconciliation-required",
                "missing-provider-reference",
                "run-reconciliation",
                &payout.updated_at,
            ),
            _ => continue,
        };
        found.push(json!({
            "payout_id": payout.id,
            "account_id": payout.account,
            "reference": payout.reference,
            "block_reason": reason,
            "kind": kind,
            "next_action": action,
            "observed_at": observed_at,
        }));
    }
    Ok(found)
}

/// Which page asks whether a payout can be requested.
pub enum View {
    /// `/account-status`. It says nothing of a balance below zero or of a failed payout, and asks for
    /// a setup that was checked within a day.
    Account,
    Payouts {
        paused_until: Option<String>,
    },
}

/// The code of what is in the way of a payout, and what its seller is told.
pub type Reason = (&'static str, &'static str);

pub const SETUP: Reason = (
    "payout-setup-incomplete",
    "Finish payout setup before you request a payout.",
);
pub const REFRESH: Reason = (
    "payout-setup-refresh-required",
    "Check your payout setup again before you request a payout.",
);
pub const REQUIREMENTS: Reason = (
    "provider-requirements-open",
    "Finish the payout details Stripe asks for before you request a payout.",
);
pub const NO_BALANCE: Reason = (
    "no-available-wallet-balance",
    "Your available balance is zero.",
);
pub const NEGATIVE: Reason = (
    "negative-balance-active",
    "Your balance is below zero. You can request a payout once it is above zero again.",
);
pub const PAUSED: Reason = (
    "recent-payout-failure",
    "A payout failed recently. You can't request another for a week after one fails.",
);
const ROLE: Reason = (
    "payout-request-permission-required",
    "Your role on this account doesn't include requesting payouts.",
);
#[cfg(test)]
pub const REASONS: [Reason; 7] = [
    SETUP,
    REFRESH,
    REQUIREMENTS,
    NO_BALANCE,
    NEGATIVE,
    PAUSED,
    ROLE,
];

/// `buildPayoutAvailability`: every reason why the account cannot ask for a payout now.
pub fn availability(
    wallet: &Value,
    readiness: &Readiness,
    may_request: bool,
    view: &View,
    now: i64,
) -> Result<Value, DbError> {
    let paused_until = match view {
        View::Account => None,
        View::Payouts { paused_until } => Some(paused_until.as_deref()),
    };
    let is_account = paused_until.is_none();
    let is_ready = readiness.is_ready();
    let needs_check = readiness
        .age(now)?
        .is_none_or(|age| is_account && age > DAY);
    let available = money::cents(wallet["available_balance_amount"].as_str().unwrap_or(""));
    let is_negative = wallet["negative_balance_status"] != "in-good-standing"
        || available.is_some_and(|cents| cents < 0);
    let paused_until = paused_until.flatten();
    let reasons: Vec<Reason> = [
        (
            !is_ready || !is_account && !readiness.has_provider_account(),
            SETUP,
        ),
        (is_ready && needs_check, REFRESH),
        (readiness.has_missing_requirements(), REQUIREMENTS),
        (available.is_none_or(|cents| cents <= 0), NO_BALANCE),
        (!is_account && is_negative, NEGATIVE),
        (paused_until.is_some(), PAUSED),
        (!may_request, ROLE),
    ]
    .into_iter()
    .filter_map(|(holds, reason)| holds.then_some(reason))
    .collect();
    Ok(json!({
        "can_request": reasons.is_empty(),
        "unavailable_reasons": reasons.iter().map(|(code, _)| code).collect::<Vec<_>>(),
        "unavailable_reason_details": reasons
            .iter()
            .map(|(code, message)| json!({ "code": code, "message": message }))
            .collect::<Vec<_>>(),
        "paused_until": paused_until,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2026-12-01T10:00:00Z, a Tuesday.
    const TUESDAY: i64 = 1_796_119_200_000;

    fn at(ms: i64) -> String {
        time::iso(ms).unwrap()
    }

    fn open(id: &str, status: &str) -> Open {
        Open {
            id: id.into(),
            account: "acc_1".into(),
            status: status.into(),
            requested: "10.00".into(),
            fee: "0.28".into(),
            net: "9.72".into(),
            currency: "usd".into(),
            reference: "PAY-1".into(),
            provider_reference: Some("po_1".into()),
            failure: failure(None, Some("account_closed"), None),
            since: at(TUESDAY),
            updated_at: at(TUESDAY),
            failed_at: None,
            pause_ends_at: at(TUESDAY + 7 * DAY),
            is_returned: false,
        }
    }

    #[test]
    fn a_payout_arrives_three_weekdays_later() {
        for (since, expected) in [
            (0, "2026-12-04T10:00:00.000Z"),
            (1, "2026-12-07T10:00:00.000Z"),
            (2, "2026-12-08T10:00:00.000Z"),
            (3, "2026-12-09T10:00:00.000Z"),
            (4, "2026-12-09T10:00:00.000Z"),
            (5, "2026-12-09T10:00:00.000Z"),
        ] {
            assert_eq!(at(arrival(TUESDAY + since * DAY)), expected, "{since}");
        }
        assert_eq!(at(arrival(TUESDAY + 7)), "2026-12-04T10:00:00.007Z");
    }

    #[test]
    fn the_next_payout_is_the_one_expected_first() {
        let later = Open {
            since: at(TUESDAY + DAY),
            ..open("pay_1", "in-transit")
        };
        let failed = open("pay_0", "failed");
        let told = next(&[
            later.clone(),
            failed.clone(),
            open("pay_3", "requested"),
            open("pay_2", "requested"),
        ]);
        assert_eq!(
            told.unwrap(),
            Some(json!({
                "payout_id": "pay_2",
                "amount": "9.72",
                "requested_amount": "10.00",
                "fee_amount": "0.28",
                "currency_code": "usd",
                "estimated_arrival_at": "2026-12-04T10:00:00.000Z",
            }))
        );
        assert_eq!(next(&[failed]).unwrap(), None);
    }

    #[test]
    fn a_payout_is_blocked_while_someone_has_to_look_at_it() {
        let kinds = |payout: Open, now| -> Vec<Value> {
            let found = blocked(&[payout], now).unwrap();
            found
                .into_iter()
                .map(|mut row| row["kind"].take())
                .collect()
        };
        let stale = 15 * 60_000;
        let requested = open("pay_1", "requested");
        assert!(kinds(requested.clone(), TUESDAY + stale - 1).is_empty());
        assert_eq!(kinds(requested, TUESDAY + stale), ["stale-requested"]);

        let sent = open("pay_1", "in-transit");
        assert!(kinds(sent.clone(), TUESDAY + 90 * DAY).is_empty());
        for provider_reference in [None, Some(String::new())] {
            let unnamed = Open {
                provider_reference,
                ..sent.clone()
            };
            assert_eq!(kinds(unnamed, TUESDAY), ["missing-provider-reference"]);
        }

        let failed = open("pay_1", "failed");
        assert_eq!(kinds(failed.clone(), TUESDAY + 90 * DAY), ["failed"]);
        let returned = Open {
            is_returned: true,
            ..failed
        };
        assert_eq!(kinds(returned.clone(), TUESDAY + 7 * DAY - 1), ["failed"]);
        assert!(kinds(returned, TUESDAY + 7 * DAY).is_empty());
    }

    #[test]
    fn a_failed_payout_says_why_and_when_it_failed() {
        let failed = Open {
            failed_at: Some(at(TUESDAY - 5)),
            ..open("pay_1", "failed")
        };
        assert_eq!(
            blocked(&[failed], TUESDAY).unwrap(),
            [json!({
                "payout_id": "pay_1",
                "account_id": "acc_1",
                "reference": "PAY-1",
                "block_reason": "The bank account is closed.",
                "kind": "failed",
                "next_action": "retry",
                "observed_at": "2026-12-01T09:59:59.995Z",
            })]
        );
    }

    #[test]
    fn a_timeline_is_in_the_order_things_happened() {
        let payout = json!({
            "requested_at": at(TUESDAY),
            "sent_at": at(TUESDAY + 2),
            "completed_at": null,
            "failed_at": at(TUESDAY + 9),
            "display_reference": "PAY-1",
            "provider_payout_reference": "po_1",
            "requested_amount": "10.00",
            "fee_amount": "0.28",
            "net_amount": "9.72",
            "currency_code": "usd",
        });
        let other = |kind: &str, ms| json!({ "occurred_at": at(TUESDAY + ms), "kind": kind });
        let entries = vec![other("wallet-credit", 9), other("wallet-debit", 0)];
        let keys = vec![other("payout-create", 1)];
        let items = in_order(&payout, entries, keys);
        let kinds: Vec<_> = items.iter().map(|item| &item["kind"]).collect();
        assert_eq!(
            kinds,
            [
                "payout-requested",
                "wallet-debit",
                "payout-create",
                "provider-payout-submitted",
                "wallet-credit",
                "payout-failed"
            ]
        );
        let told = |at: usize| (items[at]["reference"].clone(), items[at]["amount"].clone());
        assert_eq!(told(0), (json!("PAY-1"), json!("10.00")));
        assert_eq!(told(5), (json!("po_1"), json!("9.72")));
    }

    fn wallet(available: &str, status: &str) -> Value {
        json!({ "available_balance_amount": available, "negative_balance_status": status })
    }

    fn reasons(told: &Value) -> Vec<&str> {
        let codes = told["unavailable_reasons"].as_array().unwrap();
        codes.iter().map(|code| code.as_str().unwrap()).collect()
    }

    #[test]
    fn everything_in_the_way_of_a_payout_is_told_in_order() {
        let none = Readiness::example(json!({}));
        let paused = || View::Payouts {
            paused_until: Some("2026-12-08T10:00:00.000Z".into()),
        };
        let told = availability(
            &wallet("-1.00", "negative"),
            &none,
            false,
            &paused(),
            TUESDAY,
        );
        let told = told.unwrap();
        assert_eq!(
            reasons(&told),
            [
                "payout-setup-incomplete",
                "provider-requirements-open",
                "no-available-wallet-balance",
                "negative-balance-active",
                "recent-payout-failure",
                "payout-request-permission-required"
            ]
        );
        assert_eq!(told["can_request"], false);
        assert_eq!(told["paused_until"], "2026-12-08T10:00:00.000Z");
        assert_eq!(
            told["unavailable_reason_details"][2],
            json!({
                "code": "no-available-wallet-balance",
                "message": "Your available balance is zero.",
            })
        );
        let told = availability(
            &wallet("-1.00", "negative"),
            &none,
            false,
            &View::Account,
            TUESDAY,
        );
        let told = told.unwrap();
        assert_eq!(
            reasons(&told),
            [
                "payout-setup-incomplete",
                "provider-requirements-open",
                "no-available-wallet-balance",
                "payout-request-permission-required"
            ]
        );
        assert_eq!(told["paused_until"], Value::Null);
    }

    #[test]
    fn an_account_in_order_can_ask_for_a_payout() {
        let ready = |provider: Value| {
            Readiness::example(json!({
                "status": "ready",
                "missing_requirements": [],
                "provider_reference": provider,
                "updated_at": at(TUESDAY),
            }))
        };
        let good = wallet("0.01", "in-good-standing");
        let ask = |readiness: &Readiness, view: &View, now| {
            let told = availability(&good, readiness, true, view, now).unwrap();
            reasons(&told).join(" ")
        };
        let payouts = View::Payouts { paused_until: None };
        let known = ready(json!("acct_1"));
        assert_eq!(ask(&known, &payouts, TUESDAY + 90 * DAY), "");
        assert_eq!(ask(&known, &View::Account, TUESDAY + DAY), "");
        assert_eq!(
            ask(&known, &View::Account, TUESDAY + DAY + 1),
            "payout-setup-refresh-required"
        );
        let unnamed = ready(Value::Null);
        assert_eq!(ask(&unnamed, &payouts, TUESDAY), "payout-setup-incomplete");
        assert_eq!(ask(&unnamed, &View::Account, TUESDAY), "");
    }
}

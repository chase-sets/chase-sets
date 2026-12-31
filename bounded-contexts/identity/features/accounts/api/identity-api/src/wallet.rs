//! What is left in an account's wallet, which stops its closing: `accounts/api/account-closure.ts` over
//! `settlement/features/wallets/api/account-wallet-reader.ts`.

use chase_sets_api_mounts::{Answer, Failed, money};
use chase_sets_event_store::{DbError, Param, Pool, Row, Type, column};
use chase_sets_settlement_fulfillment_source_runner::wallet::{Wallet, stream};
use http::StatusCode;
use serde_json::Value;

/// The database of the context that keeps the wallets.
pub const SETTLEMENT: &str = "settlement";

/// The reasons for which an operator closes an account whatever its wallet holds: `CLOSES_WITH_MONEY`.
pub const WITH_MONEY: [&str; 4] = [
    "policy-violation",
    "fulfillment-failure",
    "payment-risk",
    "identity-verification",
];

/// A page of the wallet's own stream after a version.
const HISTORY: &str = "SELECT stream_version, event_type, payload FROM event_store_events \
    WHERE stream_id = $1 AND stream_version > $2 ORDER BY stream_version LIMIT 500";
/// `hasKeptWalletFundingFacts`: a report about added money that is still to be recorded.
const KEPT: &str =
    "SELECT EXISTS (SELECT 1 FROM settlement_wallet_funding_kept_facts WHERE account_id = $1)";

/// `readUnfinishedPayouts`: whether one of these payouts is not known to have arrived, and whether one failed
/// whose money is still to be put back. One without a page was asked for a moment ago.
const PAYOUTS: &str = "SELECT \
       COALESCE(bool_or(page.status IS NULL OR page.status NOT IN ('completed', 'failed')), false) AS under_way, \
       COALESCE(bool_or(page.status = 'failed'), false) AS failed \
     FROM unnest($1::text[]) AS asked(payout_id) \
     LEFT JOIN settlement_payout_pages page ON page.payout_id = asked.payout_id";

const REFUSED: &str = "This account can't be closed yet.";
const ON_ITS_WAY: &str =
    "A payout is still on its way to the bank. The account can be closed once it has arrived.";
const UNFINISHED: &str = "A payment, refund or dispute isn't finished yet.";
const ENFORCEMENT: &str = "To close it for enforcement, choose the reason that applies. Money left in the \
    wallet then shows in Money Health.";
const UNAVAILABLE: &str =
    "We couldn't check this account's wallet, so the account wasn't closed. Try again.";

/// `AccountWallet`, in cents.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Left {
    available: i64,
    pending: i64,
    added: i64,
    is_paying_out: bool,
    is_unfinished: bool,
}

/// Why an account cannot be closed for what its wallet holds or owes. None for an empty one.
pub async fn refusal(settlement: &Pool, account: &str, is_operator: bool) -> Option<Answer> {
    let refused = |status, code, why: &str| Some(Answer::error(status, code, why));
    match read(settlement, account).await {
        Ok(left) => {
            let why = left.told(is_operator)?;
            refused(StatusCode::CONFLICT, "account_close_wallet_not_empty", &why)
        }
        Err(_) => {
            let code = "account_close_wallet_unavailable";
            refused(StatusCode::SERVICE_UNAVAILABLE, code, UNAVAILABLE)
        }
    }
}

/// From the wallet's own stream, so money recorded a moment ago counts. What is still to be recorded is asked
/// first: a report that is recorded meanwhile is in the stream by then. A payout's money leaves the balance on this
/// stream too, so one asked for a moment ago is known before it has a page.
async fn read(settlement: &Pool, account: &str) -> Result<Left, Failed> {
    let mut session = settlement.session().await?;
    let waiting = session.query(KEPT, &[(&account, Type::TEXT)]).await?;
    let is_waiting: bool = column(waiting.first().ok_or_else(unread)?, 0)?;
    let stream = stream(account);
    let (mut wallet, mut version) = (Wallet::default(), 0);
    loop {
        let after: i64 = version;
        let params: [Param<'_>; 2] = [(&stream, Type::TEXT), (&after, Type::INT8)];
        let take = |rows: Vec<Row>| take(&mut wallet, rows, after);
        version = session.query_into(HISTORY, &params, take).await??;
        if version == after {
            break;
        }
    }
    // Every wallet is in US dollars, and an amount in anything else is not one to show.
    if !wallet.currency().eq_ignore_ascii_case("usd") {
        return Err(unread());
    }
    let payouts = wallet.payouts_out().map_err(|_| unread())?;
    let (is_paying_out, has_failed) = if payouts.is_empty() {
        (false, false)
    } else {
        let found = session
            .query(PAYOUTS, &[(&payouts, Type::TEXT_ARRAY)])
            .await?;
        let found = found.first().ok_or_else(unread)?;
        (column(found, 0)?, column(found, 1)?)
    };
    Ok(Left {
        available: wallet.available(),
        pending: wallet.pending(),
        added: wallet.added_left(),
        is_paying_out,
        is_unfinished: is_waiting || has_failed || wallet.is_unfinished(),
    })
}

/// Adds a page of events, and tells the version of the last. None may be missing between them.
fn take(wallet: &mut Wallet, rows: Vec<Row>, after: i64) -> Result<i64, Failed> {
    let mut version = after;
    for row in rows {
        let event = |row: &Row| -> Result<(i64, String, Value), DbError> {
            Ok((column(row, 0)?, column(row, 1)?, column(row, 2)?))
        };
        let (next, kind, payload) = event(&row)?;
        let applied = wallet.apply(&kind, &payload);
        if next != version + 1 || applied.is_err() {
            return Err(unread());
        }
        version = next;
    }
    Ok(version)
}

fn unread() -> Failed {
    Failed("a wallet's events could not be read".into())
}

impl Left {
    /// `whatIsLeft`, between what is refused and how an operator may do it all the same.
    fn told(self, is_operator: bool) -> Option<String> {
        let mut left = Vec::new();
        if self.available > 0 {
            left.push(format!(
                "The wallet has {} from sales. Withdraw it from the Money page, or contact support if it is too \
                small to withdraw.",
                shown(self.available)
            ));
        }
        if self.available < 0 {
            let owed = shown(-self.available);
            left.push(format!(
                "The wallet owes {owed}. Contact support to settle it."
            ));
        }
        if self.pending != 0 {
            let pending = shown(self.pending);
            left.push(format!(
                "{pending} from sales isn't available to withdraw yet."
            ));
        }
        if self.added != 0 {
            left.push(format!(
                "{} was added by card. Withdraw it to the card from the Money page, or spend it.",
                shown(self.added)
            ));
        }
        if self.is_paying_out {
            left.push(ON_ITS_WAY.into());
        }
        if self.is_unfinished {
            left.push(UNFINISHED.into());
        }
        if left.is_empty() {
            return None;
        }
        left.insert(0, REFUSED.into());
        if is_operator {
            left.push(ENFORCEMENT.into());
        }
        Some(left.join(" "))
    }
}

/// `formatMoney` of US dollars.
fn shown(cents: i64) -> String {
    let amount = money::amount(cents);
    let (sign, amount) = match amount.strip_prefix('-') {
        Some(amount) => ("-", amount),
        None => ("", amount.as_str()),
    };
    let whole = amount.len() - 3;
    let mut shown = format!("{sign}$");
    for (at, digit) in amount.char_indices() {
        if at > 0 && at < whole && (whole - at).is_multiple_of(3) {
            shown.push(',');
        }
        shown.push(digit);
    }
    shown
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dollars_are_shown_in_groups_of_three() {
        for (cents, wanted) in [
            (1, "$0.01"),
            (-1, "-$0.01"),
            (99_999, "$999.99"),
            (100_000, "$1,000.00"),
            (-12_345_678, "-$123,456.78"),
            (123_456_789, "$1,234,567.89"),
        ] {
            assert_eq!(shown(cents), wanted);
        }
    }

    #[test]
    fn what_is_left_is_told_one_sentence_each() {
        let none = Left::default();
        assert_eq!((none.told(false), none.told(true)), (None, None));
        let owing = Left {
            available: -500,
            ..none
        };
        let told = "This account can't be closed yet. The wallet owes $5.00. Contact support to settle it.";
        assert_eq!(owing.told(false).unwrap(), told);
        assert_eq!(owing.told(true).unwrap(), format!("{told} {ENFORCEMENT}"));
        let all = Left {
            available: 100_000,
            pending: 250,
            added: 1_000,
            is_paying_out: true,
            is_unfinished: true,
        };
        let told = all.told(false).unwrap();
        for part in [
            "yet. The wallet has $1,000.00 from",
            "withdraw. $2.50 from sales isn't",
            "yet. $10.00 was added",
            "spend it. A payout is still on its way to the bank. The account can be closed once it has arrived. A \
                payment, refund or dispute isn't finished yet.",
        ] {
            assert!(told.contains(part), "{told}");
        }
    }

    #[tokio::test]
    async fn a_wallet_nobody_can_read_closes_nothing() {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: std::time::Duration::ZERO,
            wait: std::time::Duration::from_millis(50),
            idle_transaction: None,
        };
        let pool = Pool::new("postgresql://nowhere.invalid/none", limits);
        let refused = refusal(&pool, "acc_1", false).await.unwrap();
        assert_eq!(refused.status, StatusCode::SERVICE_UNAVAILABLE);
        let told = refused.body.to_string();
        assert!(told.contains("account_close_wallet_unavailable"), "{told}");
    }
}

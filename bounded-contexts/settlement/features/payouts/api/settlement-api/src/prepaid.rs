//! The money an account added by card, lot by lot, as its wallet has it: `wallets/api/prepaid-funding-candidates.ts`
//! for the account itself, and `getPrepaidBalance` for an operator.

use crate::{Stop, not_found, wallet};
use chase_sets_api_mounts::{Answer, Failed, Query};
use chase_sets_event_store::{Session, Type};
use chase_sets_settlement_fulfillment_source_runner::wallet::Wallet;
use http::StatusCode;
use serde_json::{Value, json};

/// `PREPAID_FUNDING_CANDIDATES_PAGE_SIZE`
const MOST: usize = 100;
/// `hasLedgerEntry`
const IS_SHOWN: &str =
    "SELECT 1 FROM settlement_ledger_entry_pages WHERE ledger_entry_id = $1 AND account_id = $2";

pub const INVALID: &str = "This page of added funds is not valid.";
pub const CHANGED: &str =
    "Your balance changed while this list was loading. Load it again from the start.";
pub const NO_FUNDING: &str = "These funds are not in your balance yet.";

/// Which lots are asked for: so many after one, of a wallet that is as it was on the first page.
#[derive(Debug, Eq, PartialEq)]
pub struct Asked<'a> {
    limit: usize,
    after: Option<(&'a str, i64)>,
}

/// `/^\d{1,15}$/`
fn whole(text: &str) -> Option<i64> {
    let is_whole = (1..=15).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit());
    is_whole.then(|| text.parse().ok()).flatten()
}

fn invalid() -> Stop {
    Stop::Refused(Answer::error(
        StatusCode::BAD_REQUEST,
        "prepaid_funding_candidates_invalid",
        INVALID,
    ))
}

impl<'a> Asked<'a> {
    pub fn read(query: &'a Query) -> Result<Self, Stop> {
        Self::of(query).ok_or_else(invalid)
    }

    /// A cursor travels with the revision its first page answered. One without the other is refused.
    fn of(query: &'a Query) -> Option<Self> {
        let limit = query.get("limit").map_or(Some(MOST as i64), whole)?;
        let limit = usize::try_from(limit).ok()?;
        if !(1..=MOST).contains(&limit) {
            return None;
        }
        let after = match (query.get("after"), query.get("revision")) {
            (None, None) => None,
            (after, revision) => {
                Some((after.filter(|after| !after.is_empty())?, whole(revision?)?))
            }
        };
        Some(Self { limit, after })
    }
}

/// Every lot, in the order of their ids.
fn candidates(wallet: &Wallet, account: &str) -> Vec<Value> {
    let detail = wallet.prepaid(account);
    let list = |name: &str| detail[name].as_array().cloned().unwrap_or_default();
    let refunds = list("refundReservations");
    let mut lots: Vec<Value> = list("lots")
        .iter()
        .map(|lot| {
            let of_lot = refunds
                .iter()
                .filter(|refund| refund["fundingId"] == lot["fundingId"]);
            let refunds = of_lot.map(|refund| {
                json!({
                    "reservation_id": refund["reservationId"],
                    "refund_id": refund["refundId"],
                    "amount": refund["amount"],
                    "status": refund["status"],
                    "reserved_at": refund["reservedAt"],
                    "settled_at": refund["settledAt"],
                })
            });
            json!({
                "funding_id": lot["fundingId"],
                "currency_code": detail["currencyCode"],
                "captured_at": lot["capturedAt"],
                "requested_amount": lot["requestedAmount"],
                "fee_amount": lot["feeAmount"],
                "gross_amount": lot["grossAmount"],
                "spent_amount": lot["spentAmount"],
                "refunded_amount": lot["refundedAmount"],
                "clawed_back_amount": lot["clawedBackAmount"],
                "remaining_amount": lot["remainingAmount"],
                "unreserved_amount": lot["spendableAmount"],
                "refundable": lot["refundableAmount"] != "0.00",
                "refundable_amount": lot["refundableAmount"],
                "refunds": refunds.collect::<Vec<_>>(),
            })
        })
        .collect();
    // As JavaScript compares them.
    lots.sort_by_cached_key(|lot| id(lot).encode_utf16().collect::<Vec<_>>());
    lots
}

fn id(lot: &Value) -> &str {
    lot["funding_id"].as_str().unwrap_or_default()
}

/// `pagePrepaidFundingCandidates`
fn page(wallet: &Wallet, revision: i64, account: &str, asked: &Asked<'_>) -> Result<Value, Stop> {
    if asked.after.is_some_and(|(_, seen)| seen != revision) {
        return Err(Stop::Refused(Answer::error(
            StatusCode::CONFLICT,
            "prepaid_funding_candidates_changed",
            CHANGED,
        )));
    }
    let all = candidates(wallet, account);
    let start = match asked.after {
        None => 0,
        Some((last, _)) => {
            let last = all.iter().position(|lot| id(lot) == last);
            last.ok_or_else(invalid)? + 1
        }
    };
    let items = &all[start..all.len().min(start + asked.limit)];
    let has_more = start + items.len() < all.len();
    Ok(json!({
        "revision": revision,
        "total_lot_count": all.len(),
        "refundable_total_amount": wallet.refundable_total(),
        "items": items,
        "next_cursor": items.last().filter(|_| has_more).map(id),
    }))
}

async fn read(db: &mut Session, account: &str) -> Result<(Wallet, i64), Failed> {
    Ok(wallet::folded(db, account).await?)
}

/// `GET /wallet/prepaid-funding-candidates`
pub async fn all(db: &mut Session, account: &str, asked: &Asked<'_>) -> Result<Value, Stop> {
    let (wallet, revision) = read(db, account).await?;
    page(&wallet, revision, account, asked)
}

/// `GET /wallet/prepaid-funding-candidates/:fundingId`: a lot is told once the wallet's page has it as well.
pub async fn single(db: &mut Session, account: &str, funding: &str) -> Result<Value, Stop> {
    let (wallet, _) = read(db, account).await?;
    let mut lots = candidates(&wallet, account).into_iter();
    let lot = lots
        .find(|lot| id(lot) == funding)
        .ok_or_else(|| not_found(NO_FUNDING))?;
    let entry = format!("led_wallet_funding_{funding}");
    let shown = db
        .query(IS_SHOWN, &[(&entry, Type::TEXT), (&account, Type::TEXT)])
        .await?;
    if shown.is_empty() {
        return Err(not_found(NO_FUNDING));
    }
    Ok(lot)
}

/// `GET /wallet/prepaid/accounts/:accountId`
pub async fn of_account(db: &mut Session, account: &str) -> Result<Value, Stop> {
    let (wallet, _) = read(db, account).await?;
    Ok(wallet.prepaid(account))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wallet(fundings: &[&str]) -> Wallet {
        let mut wallet = Wallet::default();
        let opened = json!({ "accountId": "acc_1", "currencyCode": "usd", "openedAt": "2026-12-01T00:00:00.000Z" });
        wallet.apply("settlement.wallet.opened", &opened).unwrap();
        for funding in fundings {
            let funded = json!({
                "fundingId": funding,
                "requestedAmount": "10.00",
                "feeAmount": "0.59",
                "grossAmount": "10.59",
                "capturedAt": "2026-12-01T00:00:00.000Z",
            });
            wallet
                .apply("settlement.wallet.prepaid-funded.v1", &funded)
                .unwrap();
        }
        wallet
    }

    fn code(told: Result<Value, Stop>) -> Value {
        match told {
            Err(Stop::Refused(refused)) => refused.body["error"]["code"].clone(),
            told => panic!("{told:?}"),
        }
    }

    #[test]
    fn a_cursor_travels_with_its_revision() {
        let read = |text: &str| {
            let query = Query::parse(Some(text));
            Asked::of(&query).map(|asked| {
                let after = asked.after.map(|(id, revision)| (id.to_owned(), revision));
                (asked.limit, after)
            })
        };
        assert_eq!(read(""), Some((100, None)));
        assert_eq!(
            read("limit=007&after=wfp_1&revision=0"),
            Some((7, Some(("wfp_1".into(), 0))))
        );
        for refused in [
            "limit=0",
            "limit=101",
            "limit=",
            "limit=1.0",
            "limit=%201",
            "limit=1000000000000000",
            "after=wfp_1",
            "revision=1",
            "after=&revision=1",
            "after=wfp_1&revision=-1",
        ] {
            assert_eq!(read(refused), None, "{refused}");
        }
    }

    #[test]
    fn every_lot_is_on_one_page_of_an_unchanged_wallet() {
        let wallet = wallet(&["wfp_3", "wfp_1", "wfp_2"]);
        let read = |limit, after| page(&wallet, 4, "acc_1", &Asked { limit, after });
        let first = read(2, None).unwrap();
        assert_eq!(first["next_cursor"], "wfp_2");
        assert_eq!(first["total_lot_count"], 3);
        assert_eq!(first["refundable_total_amount"], "30.00");
        assert_eq!(
            first["items"][0],
            json!({
                "funding_id": "wfp_1",
                "currency_code": "usd",
                "captured_at": "2026-12-01T00:00:00.000Z",
                "requested_amount": "10.00",
                "fee_amount": "0.59",
                "gross_amount": "10.59",
                "spent_amount": "0.00",
                "refunded_amount": "0.00",
                "clawed_back_amount": "0.00",
                "remaining_amount": "10.00",
                "unreserved_amount": "10.00",
                "refundable": true,
                "refundable_amount": "10.00",
                "refunds": [],
            })
        );
        let last = read(2, Some(("wfp_2", 4))).unwrap();
        assert_eq!(last["items"][0]["funding_id"], "wfp_3");
        assert_eq!(last["next_cursor"], Value::Null);
        let past = read(2, Some(("wfp_3", 4))).unwrap();
        assert_eq!(past["items"], json!([]));
        assert_eq!(
            code(read(2, Some(("wfp_9", 4)))),
            "prepaid_funding_candidates_invalid"
        );
        assert_eq!(
            code(read(2, Some(("wfp_9", 3)))),
            "prepaid_funding_candidates_changed"
        );
    }
}

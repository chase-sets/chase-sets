//! What an operator reads of wallet adjustments: `wallet-adjustment-route.ts` and
//! `wallet-adjustment-queries.ts`.

use crate::{
    Stop, count, list, not_found, objects, one,
    page::{Page, id, invalid},
    wallet,
};
use chase_sets_api_mounts::{Answer, Query};
use chase_sets_event_store::{DbError, Session, Type};
use serde_json::Value;

macro_rules! adjustment {
    () => {
        object!(
            adjustment_id,
            status,
            target_account_id,
            display_reference,
            direction,
            amount text,
            currency_code,
            reason_code,
            explanation,
            evidence_references,
            reversal_of_adjustment_id,
            reversed_by_adjustment_id,
            requested_by,
            requested_at time,
            self_benefiting,
            approved_by,
            approved_at time,
            elevation_required,
            elevation_reasons,
            elevation_approved_by,
            creates_or_increases_negative_balance,
            reversal_after_funds_settled,
            high_value_credit_threshold_amount text,
            high_value_debit_threshold_amount text,
            recent_auth_max_age_minutes,
            rejected_by,
            rejected_at time,
            rejection_reason,
            posted_ledger_entry_id,
            posted_at time,
            available_balance_before text,
            available_balance_after text,
            reversed_at time,
            updated_at time,
        )
    };
}

/// Every one of them where the account or the status is null.
macro_rules! chosen {
    () => {
        " FROM settlement_wallet_adjustment_pages WHERE ($1 IS NULL OR target_account_id = $1) AND ($2 IS NULL OR status = $2)"
    };
}

const ONE: &str = concat!(
    "SELECT ",
    adjustment!(),
    " FROM settlement_wallet_adjustment_pages WHERE adjustment_id = $1"
);

const PAGE: &str = concat!(
    "SELECT ",
    adjustment!(),
    chosen!(),
    " ORDER BY requested_at DESC, adjustment_id DESC LIMIT $3 OFFSET $4"
);

const COUNT: &str = concat!("SELECT COUNT(*)", chosen!());

const STATUSES: [&str; 5] = ["requested", "approved", "rejected", "posted", "reversed"];

/// `parseStatusFilter`
fn status(query: &Query) -> Result<Option<&str>, Answer> {
    match query.get("status") {
        None | Some("") => Ok(None),
        Some(status) if STATUSES.contains(&status) => Ok(Some(status)),
        Some(_) => Err(invalid(
            "status",
            "invalid_status",
            "Status filter is not a recognized adjustment status.",
        )),
    }
}

/// Which adjustments an operator asks for.
#[derive(Debug, Eq, PartialEq)]
pub struct Asked<'a> {
    account: Option<&'a str>,
    status: Option<&'a str>,
    page: Page,
}

impl<'a> Asked<'a> {
    /// `GET /wallet-adjustments`
    pub fn among_all(query: &'a Query) -> Result<Self, Answer> {
        let (page, status) = (Page::strict(query)?, status(query)?);
        let account = match query.get("targetAccountId") {
            None | Some("") => None,
            Some(account) => Some(id(account, "acc", "accountId")?),
        };
        Ok(Self {
            account,
            status,
            page,
        })
    }

    /// `GET /wallet-adjustments/accounts/:accountId/adjustments`
    pub fn of_one(account: &'a str, query: &'a Query) -> Result<Self, Answer> {
        Ok(Self {
            account: Some(id(account, "acc", "accountId")?),
            page: Page::strict(query)?,
            status: status(query)?,
        })
    }
}

pub async fn all(db: &mut Session, asked: &Asked<'_>) -> Result<Value, DbError> {
    let chosen = [
        (&asked.account as _, Type::TEXT),
        (&asked.status as _, Type::TEXT),
    ];
    let total = count(db, COUNT, &chosen).await?;
    let [account, status] = chosen;
    let rows = db
        .query(
            PAGE,
            &[
                account,
                status,
                (&asked.page.limit, Type::INT8),
                (&asked.page.offset, Type::INT8),
            ],
        )
        .await?;
    Ok(list(objects(&rows)?, total))
}

/// `GET /wallet-adjustments/:adjustmentId`
pub async fn single(db: &mut Session, adjustment: &str) -> Result<Value, Stop> {
    let found = one(db, ONE, &[(&adjustment, Type::TEXT)]).await?;
    found.ok_or_else(|| not_found(wallet::NO_ADJUSTMENT))
}

/// `GET /wallet-adjustments/accounts/:accountId/summary`: the wallet of an account that has one.
pub async fn wallet_of(db: &mut Session, account: &str) -> Result<Value, Stop> {
    let wallet = wallet::read(db, account).await?;
    if wallet["opened_at"].is_null() && wallet["updated_at"].is_null() {
        return Err(not_found(NO_ACCOUNT));
    }
    Ok(wallet)
}

pub const NO_ACCOUNT: &str = "Wallet account not found.";

#[cfg(test)]
mod tests {
    use super::*;

    /// Every part of it is refused before a part named after it.
    #[test]
    fn what_is_asked_for_is_checked_in_order() {
        let told = |asked: Result<Asked<'_>, Answer>| {
            asked.unwrap_err().body["error"]["details"][0]["field"].take()
        };
        let query = |text| Query::parse(Some(text));
        for (asked, field) in [
            ("limit=0&offset=-1&status=x&targetAccountId=x", "limit"),
            ("offset=-1&status=x&targetAccountId=x", "offset"),
            ("status=x&targetAccountId=x", "status"),
            ("targetAccountId=x", "accountId"),
        ] {
            assert_eq!(told(Asked::among_all(&query(asked))), field, "{asked}");
        }
        let every = query("limit=0&offset=-1&status=x");
        assert_eq!(told(Asked::of_one("x", &every)), "accountId");
        assert_eq!(told(Asked::of_one("acc_1", &every)), "limit");

        let some = query("targetAccountId=+acc_1&status=posted&limit=2");
        let page = Page {
            limit: 2,
            offset: 0,
        };
        let asked = Asked {
            account: Some("acc_1"),
            status: Some("posted"),
            page,
        };
        assert_eq!(Asked::among_all(&some), Ok(asked));
    }

    #[test]
    fn a_status_is_one_an_adjustment_can_have() {
        let read = |text| status(&Query::parse(Some(text))).map(|status| status.map(str::to_owned));
        assert_eq!(read(""), Ok(None));
        assert_eq!(read("status="), Ok(None));
        assert_eq!(read("status=posted"), Ok(Some("posted".into())));
        for refused in ["status=Posted", "status=posted+", "status=draft"] {
            let told = read(refused).unwrap_err();
            assert_eq!(
                told.body["error"]["details"][0]["code"], "invalid_status",
                "{refused}"
            );
        }
    }
}

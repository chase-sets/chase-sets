//! An account's wallet, its ledger and what an adjustment did to it: `wallets/read-model/queries.ts`
//! and `wallet-adjustment-queries.ts`.

use crate::{Stop, count, list, not_found, objects, one};
use chase_sets_api_mounts::{Failed, Page, money};
use chase_sets_event_store::{DbError, Param, Row, Session, StoreError, Type, column};
use chase_sets_projection_runner::js;
use chase_sets_settlement_fulfillment_source_runner::wallet::{Wallet, stream};
use serde_json::{Value, json};

/// A wallet as it is stored: `walletSelect`.
macro_rules! wallet {
    () => {
        object!(
            account_id,
            currency_code,
            pending_balance_amount text,
            available_balance_amount text,
            prepaid_balance_amount text,
            total_credited_amount text,
            total_debited_amount text,
            negative_balance_status,
            negative_balance_started_at time,
            collections_escalated_at time,
            opened_at time,
            updated_at time,
        )
    };
}
pub(crate) use wallet;

const WALLET: &str = concat!(
    "SELECT ",
    wallet!(),
    " FROM settlement_wallet_pages WHERE account_id = $1"
);

const ENTRIES: &str = concat!(
    "SELECT ",
    object!(
        ledger_entry_id,
        account_id,
        kind,
        direction,
        amount text,
        currency_code,
        funds_status,
        order_id,
        payment_id,
        payout_id,
        description,
        posted_at time,
        available_at time,
        updated_at time,
        prepaid_amount text,
        adjustment_id,
        adjustment_display_reference,
        adjustment_status,
        adjustment_reason_code,
        adjustment_reversal_of_adjustment_id,
        adjustment_reversed_by_adjustment_id,
    ),
    " FROM settlement_ledger_entry_pages \
    LEFT JOIN (SELECT posted_ledger_entry_id, adjustment_id, display_reference AS adjustment_display_reference, status AS adjustment_status, reason_code AS adjustment_reason_code, \
        reversal_of_adjustment_id AS adjustment_reversal_of_adjustment_id, reversed_by_adjustment_id AS adjustment_reversed_by_adjustment_id \
        FROM settlement_wallet_adjustment_pages) AS adjustment ON posted_ledger_entry_id = ledger_entry_id \
    WHERE account_id = $1 ORDER BY posted_at DESC, ledger_entry_id DESC LIMIT $2 OFFSET $3"
);

const ENTRY_COUNT: &str =
    "SELECT COUNT(*) FROM settlement_ledger_entry_pages WHERE account_id = $1";

/// What an account is told of an adjustment. Who asked for it, why and by which rule is for
/// operators only, and a linked adjustment is named by its reference.
const OWN_ADJUSTMENT: &str = concat!(
    "SELECT ",
    object!(
        status,
        display_reference,
        direction,
        amount text,
        currency_code,
        reason_code,
        requested_at time,
        posted_at time,
        available_balance_before text,
        available_balance_after text,
        reversed_at time,
        reversal_of_display_reference,
        reversed_by_display_reference,
    ),
    " FROM settlement_wallet_adjustment_pages \
    LEFT JOIN (SELECT adjustment_id AS original_id, display_reference AS reversal_of_display_reference FROM settlement_wallet_adjustment_pages) AS original ON original_id = reversal_of_adjustment_id \
    LEFT JOIN (SELECT adjustment_id AS reversal_id, display_reference AS reversed_by_display_reference FROM settlement_wallet_adjustment_pages) AS reversal ON reversal_id = reversed_by_adjustment_id \
    WHERE target_account_id = $1 AND (adjustment_id = $2 OR display_reference = $3)"
);

/// `getWallet`: an account no money has reached has an empty wallet.
pub async fn read(db: &mut Session, account: &str) -> Result<Value, DbError> {
    let wallet = one(db, WALLET, &[(&account, Type::TEXT)]).await?;
    Ok(wallet.unwrap_or_else(|| {
        json!({
            "account_id": account,
            "currency_code": "usd",
            "pending_balance_amount": "0.00",
            "available_balance_amount": "0.00",
            "prepaid_balance_amount": "0.00",
            "total_credited_amount": "0.00",
            "total_debited_amount": "0.00",
            "negative_balance_status": "in-good-standing",
            "negative_balance_started_at": null,
            "collections_escalated_at": null,
            "opened_at": null,
            "updated_at": null,
        })
    }))
}

/// A page of the wallet's own stream after a version.
const HISTORY: &str = "SELECT stream_version, event_type, payload FROM event_store_events \
    WHERE stream_id = $1 AND stream_version > $2 ORDER BY stream_version LIMIT 500";

/// `GET /wallet`: the wallet, and the one figure a page can offer for a purchase.
pub async fn own(db: &mut Session, account: &str) -> Result<Value, Stop> {
    let mut wallet = read(db, account).await?;
    wallet["spendable_balance_amount"] = spendable(db, &wallet).await?.into();
    Ok(wallet)
}

/// `getSpendableBalanceAmount`: only a wallet that holds money added by card sets some of it aside,
/// and its stream says what.
pub async fn spendable(db: &mut Session, wallet: &Value) -> Result<String, Stop> {
    let text = |name: &str| wallet[name].as_str().unwrap_or_default();
    if money::stored(text("prepaid_balance_amount"))? <= 0 {
        return Ok(text("available_balance_amount").to_owned());
    }
    let (wallet, _) = folded(db, text("account_id")).await.map_err(Failed::from)?;
    Ok(wallet.spendable())
}

/// `loadWalletState`: a wallet as its own stream has it, with the version of its last event. Nobody has opened
/// one without events.
pub async fn folded(db: &mut Session, account: &str) -> Result<(Wallet, i64), StoreError> {
    let stream = stream(account);
    let (mut wallet, mut version) = (Wallet::default(), 0_i64);
    loop {
        let after = version;
        let params: [Param<'_>; 2] = [(&stream, Type::TEXT), (&after, Type::INT8)];
        // A wallet's history can be long, so nothing of a page is kept once it is read.
        let read = |rows: Vec<Row>| {
            for row in &rows {
                let (next, kind, payload) = event(row).map_err(StoreError::Db)?;
                wallet
                    .apply(&kind, &payload)
                    .map_err(|_| StoreError::History)?;
                version = next;
            }
            Ok::<_, StoreError>(())
        };
        db.query_into(HISTORY, &params, read)
            .await
            .map_err(StoreError::Db)??;
        if version == after {
            return Ok((wallet, version));
        }
    }
}

fn event(row: &Row) -> Result<(i64, String, Value), DbError> {
    Ok((column(row, 0)?, column(row, 1)?, column(row, 2)?))
}

/// `listWalletEntries`: as operators read them.
pub async fn entries(db: &mut Session, account: &str, page: Page) -> Result<Value, DbError> {
    let total = count(db, ENTRY_COUNT, &[(&account, Type::TEXT)]).await?;
    let rows = db
        .query(
            ENTRIES,
            &[
                (&account, Type::TEXT),
                (&page.limit, Type::INT8),
                (&page.offset, Type::INT8),
            ],
        )
        .await?;
    Ok(list(objects(&rows)?, total))
}

/// The same as the account itself reads them.
pub async fn own_entries(db: &mut Session, account: &str, page: Page) -> Result<Value, DbError> {
    let mut told = entries(db, account, page).await?;
    if let Some(entries) = told["items"].as_array_mut() {
        entries.iter_mut().for_each(own_entry);
    }
    Ok(told)
}

/// `accountLedgerEntry`: an adjustment is described by an operator, and a payout that came back by
/// the provider. Neither is for the account.
fn own_entry(entry: &mut Value) {
    let is_returned_payout = !entry["payout_id"].is_null() && entry["direction"] == "credit";
    if entry["kind"] == "adjustment" || is_returned_payout {
        entry["description"] = Value::Null;
    }
}

/// `getWalletAdjustmentForAccount`: by its id as it is written, or by its reference in any case.
/// Another account's is not found.
pub async fn own_adjustment(
    db: &mut Session,
    account: &str,
    reference: &str,
) -> Result<Value, Stop> {
    let (id, reference) = named(reference);
    let adjustment = one(
        db,
        OWN_ADJUSTMENT,
        &[
            (&account, Type::TEXT),
            (&id, Type::TEXT),
            (&reference, Type::TEXT),
        ],
    )
    .await?;
    adjustment.ok_or_else(|| not_found(NO_ADJUSTMENT))
}

pub const NO_ADJUSTMENT: &str = "Wallet adjustment not found.";

fn named(given: &str) -> (Option<&str>, Option<String>) {
    let given = js::trim(given);
    let is_id = given
        .get(..4)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("wad_"));
    match given {
        "" => (None, None),
        id if is_id => (Some(id), None),
        reference => (None, Some(reference.to_uppercase())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_account_does_not_read_the_words_of_operators_or_the_provider() {
        for (kind, direction, payout, is_told) in [
            ("sale", "credit", None, true),
            ("payout", "debit", Some("pay_1"), true),
            ("payout", "credit", Some("pay_1"), false),
            ("adjustment", "credit", None, false),
            ("adjustment", "debit", None, false),
        ] {
            let entry = |description: Option<&str>| {
                json!({
                    "kind": kind,
                    "direction": direction,
                    "payout_id": payout,
                    "description": description,
                })
            };
            let mut told = entry(Some("words"));
            own_entry(&mut told);
            assert_eq!(
                told,
                entry(is_told.then_some("words")),
                "{kind} {direction}"
            );
        }
    }

    #[test]
    fn an_adjustment_is_named_by_its_id_or_its_reference() {
        assert_eq!(named(" wad_01aB "), (Some("wad_01aB"), None));
        assert_eq!(named("WAD_01AB"), (Some("WAD_01AB"), None));
        assert_eq!(named("wad-1a2b"), (None, Some("WAD-1A2B".into())));
        assert_eq!(named("w\u{e4}d"), (None, Some("W\u{c4}D".into())));
        for nothing in ["", " \u{feff}"] {
            assert_eq!(named(nothing), (None, None));
        }
    }
}

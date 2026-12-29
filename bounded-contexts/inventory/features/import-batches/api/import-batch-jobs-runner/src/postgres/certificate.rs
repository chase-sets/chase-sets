//! One card carries each grading company's certification number, so a seller has it in
//! stock on one item. An item that comes into stock takes its certificate in the
//! transaction that stores it, or its row is refused (`claimCertificatesInTransaction`
//! of inventory-items/api/certificate-claim.ts).
//!
//! Nothing gives a certificate back: a holder whose own events add up to no stock no
//! longer has it.
use super::{Error, Handler, column, commit::Undone, execute, query};
use crate::{
    commit::certificate,
    plan::{NOTHING_ADDED, current},
};
use chase_sets_projection_runner::postgres::predicate::named;
use serde_json::Value;
use std::collections::BTreeSet;

/// `STOCK_OWNER_LOCK_SQL`.
pub(crate) const OWNER_LOCK: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('owner_stream:' || $1::text, 0))";
const GRADED: &str = "SELECT payload->'gradedCard' AS graded_card FROM event_store_events
     WHERE stream_id = $1 ORDER BY stream_version LIMIT 1";

/// `certificationKeySql`.
macro_rules! key {
    ($text:literal) => {
        concat!(
            "regexp_replace(regexp_replace(upper(normalize(",
            $text,
            ", NFKC)), '\\s', '', 'g'), '^#', '')"
        )
    };
}

/// The statements of `holdCertificateInTransaction`. The first locks the certificate
/// until the transaction ends, also when it changes nothing.
pub(crate) const TAKE: &str = concat!(
    "INSERT INTO inventory_certificate_holders AS holder (account_id,grading_company,certificate,item_id)
     VALUES ($1,upper($2::text),",
    key!("$3::text"),
    ",$4)
     ON CONFLICT (account_id,grading_company,certificate) DO UPDATE SET item_id = holder.item_id
     RETURNING item_id"
);
pub(crate) const HOLD: &str = concat!(
    "UPDATE inventory_certificate_holders SET item_id = $4
     WHERE account_id = $1 AND grading_company = upper($2::text)
       AND certificate = ",
    key!("$3::text"),
    " AND item_id <> $4"
);
pub(crate) const LISTED: &str = concat!(
    "SELECT item.item_id FROM inventory_items AS item
     WHERE item.account_id = $1 AND item.total_quantity > 0
       AND upper(item.graded_card->>'gradingCompany') = upper($2::text)
       AND ",
    key!("item.graded_card->>'certificationNumber'"),
    " = ",
    key!("$3::text")
);

/// Takes the certificate of an item that has none in stock and is about to have some.
/// `graded` is the card its creation names, or none to read that.
pub(super) async fn claim(
    handler: &Handler<'_>,
    account: &str,
    item: &str,
    graded: Option<&Value>,
) -> Result<(), Undone> {
    let own = format!("inventory.item-{item}");
    let graded = match graded {
        Some(graded) => graded.clone(),
        None => {
            let first = query(handler, GRADED, &[&own]).await?;
            let first = first.first().ok_or(Error::Handler)?;
            column::<Option<Value>>(first, "graded_card")?.unwrap_or_default()
        }
    };
    let Some((company, number)) = certificate(&graded)? else {
        return Ok(());
    };
    // Every writer locks the item's stock first and its certificate then, so that no two
    // wait on each other. The append that follows closes the stock under the same locks.
    let stock = named("repricing-stock", &[account, item]);
    let allocation = format!("inventory.channel-stock-allocation-{item}");
    for key in [&stock, &allocation, &own] {
        query(handler, OWNER_LOCK, &[key]).await?;
    }
    let held = query(handler, TAKE, &[&account, &company, &number, &item]).await?;
    execute(handler, HOLD, &[&account, &company, &number, &item]).await?;
    // One stored without a record is found by the stock list.
    let listed = query(handler, LISTED, &[&account, &company, &number]).await?;
    let others = held.iter().chain(&listed);
    let others = others.map(|row| column::<String>(row, "item_id"));
    let mut others = others.collect::<Result<BTreeSet<_>, _>>()?;
    others.remove(item);
    for other in others {
        // Its own events decide, as the list may be behind them.
        let history = handler
            .target_stream(&format!("inventory.item-{other}"))
            .await;
        let total = match history {
            Err(Error::Handler) => None,
            history => match history?.as_slice() {
                [] => Some(0),
                history => current(history, &other, account).map(|now| now.total),
            },
        };
        let words = match total {
            None => UNREADABLE.to_owned(),
            Some(1..) => in_use(company, number),
            Some(_) => continue,
        };
        return Err(Undone::Refused(format!("{words} {NOTHING_ADDED}")));
    }
    Ok(())
}

pub(crate) const UNREADABLE: &str = "Another item has this certification number and we can't read its stock history, so this one can't come into stock. Contact support.";

/// `CertificateInUseError`.
pub(crate) fn in_use(company: &str, number: &str) -> String {
    format!("{company} certification number {number} is already in your inventory.")
}

//! One card carries each grading company's certification number, so a seller has it in stock on one
//! item: `certificate-claim.ts` and `certified-slabs.ts`. An item that comes into stock takes its
//! certificate in the transaction that stores it, after its streams are closed, or is refused.
//!
//! Nothing gives a certificate back: a holder whose own events add up to no stock no longer has it.

use crate::{
    mutations::{Stop, Work, text},
    stock,
};
use chase_sets_api_mounts::rows;
use chase_sets_event_store::{StoreError, Stored, column, read_stream};
use chase_sets_inventory_order_reservation_runner::stock::whole;
use chase_sets_projection_runner::js;
use serde_json::Value;
use std::collections::BTreeSet;

pub const UNREADABLE: &str = "Another item has this certification number and we can't read its stock history, so this one can't come into stock. Contact support.";

/// `certificationKeySql`
macro_rules! key {
    ($text:literal) => {
        concat!(
            "regexp_replace(regexp_replace(upper(normalize(",
            $text,
            ", NFKC)), '\\s', '', 'g'), '^#', '')"
        )
    };
}
pub(crate) use key;
/// The statements of `holdCertificateInTransaction`. The first keeps the certificate locked until the
/// transaction ends, also where it changes nothing.
const TAKE: &str = concat!(
    "INSERT INTO inventory_certificate_holders AS holder (account_id, grading_company, certificate, item_id) \
    VALUES ($1, upper($2::text), ",
    key!("$3::text"),
    ", $4) ON CONFLICT (account_id, grading_company, certificate) DO UPDATE SET item_id = holder.item_id \
    RETURNING item_id"
);
const HOLD: &str = concat!(
    "UPDATE inventory_certificate_holders SET item_id = $4 \
    WHERE account_id = $1 AND grading_company = upper($2::text) AND certificate = ",
    key!("$3::text"),
    " AND item_id <> $4"
);
const LISTED: &str = concat!(
    "SELECT item.item_id FROM inventory_items AS item WHERE item.account_id = $1 AND item.total_quantity > 0 \
        AND upper(item.graded_card->>'gradingCompany') = upper($2::text) AND ",
    key!("item.graded_card->>'certificationNumber'"),
    " = ",
    key!("$3::text")
);

/// `namesOneCard`
pub fn names_one_card(number: &str) -> bool {
    number.bytes().any(|digit| (b'1'..=b'9').contains(&digit))
}

/// The company and the number, where the number names a card at all.
fn certificate(card: &Value) -> Result<Option<[&str; 2]>, Stop> {
    let number = match &card["certificationNumber"] {
        Value::Null => return Ok(None),
        number => number.as_str().ok_or_else(rows::unread)?,
    };
    if !names_one_card(number) {
        return Ok(None);
    }
    let company = card["gradingCompany"].as_str().ok_or_else(rows::unread)?;
    Ok(Some([company, number]))
}

/// Takes the certificate of an item that has nothing in stock and is about to have some.
pub async fn claim(
    work: &mut Work<'_>,
    account: &str,
    item: &str,
    card: &Value,
) -> Result<(), Stop> {
    claim_from(work, account, item, card, None).await
}

/// The same where the card comes from another item, which has nothing in stock any more once this is stored.
pub async fn claim_from(
    work: &mut Work<'_>,
    account: &str,
    item: &str,
    card: &Value,
    left: Option<&str>,
) -> Result<(), Stop> {
    let Some([company, number]) = certificate(card)? else {
        return Ok(());
    };
    let of = [text(&account), text(&company), text(&number), text(&item)];
    let mut others = work.session().query(TAKE, &of).await?;
    work.session().execute(HOLD, &of).await?;
    // One stored without a record is found by the stock list.
    others.extend(work.session().query(LISTED, &of[..3]).await?);
    let others = others.iter().map(|row| column(row, 0));
    let mut others = others.collect::<Result<BTreeSet<String>, _>>()?;
    others.retain(|other| other != item && Some(other.as_str()) != left);
    for other in others {
        // Its own events decide, as the list may be behind them.
        let history = read_stream(work.session(), &stock::stream(&other), usize::MAX).await;
        let total = match history {
            Err(StoreError::History) => None,
            history => on_hand(&history?),
        };
        match total {
            None => return Err(Stop::refused(UNREADABLE)),
            Some(1..) => return Err(Stop::refused(in_use(company, number))),
            Some(_) => {}
        }
    }
    Ok(())
}

/// `CertificateInUseError`
fn in_use(company: &str, number: &str) -> String {
    format!("{company} certification number {number} is already in your inventory.")
}

/// Whether a refusal is the one of a number that another item has.
pub fn is_in_use(why: &str, number: &str) -> bool {
    let company = why.split_once(" certification number ");
    company.is_some_and(|(company, _)| why == in_use(company, js::trim(number)))
}

/// What an item's own events add up to. None where they do not.
pub fn on_hand(history: &[Stored]) -> Option<i64> {
    history.iter().try_fold(0_i64, |total, event| {
        let data = &event.payload;
        match event.kind.as_str() {
            "inventory.item.created" => whole(&data["totalQuantity"]),
            "inventory.item.adjusted" => total.checked_add(whole(&data["quantityDelta"])?),
            "inventory.item.offline-sale-recorded" | "inventory.item.stock-authority-claimed" => {
                Some(total)
            }
            _ => None,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_number_with_no_digit_but_zero_names_no_card() {
        let card =
            |number: Value| json!({ "gradingCompany": "PSA", "certificationNumber": number });
        for none in [json!(null), json!(""), json!("N/A"), json!("000")] {
            assert_eq!(certificate(&card(none)), Ok(None));
        }
        assert_eq!(certificate(&Value::Null), Ok(None));
        let one = card(json!("# 0012"));
        assert_eq!(certificate(&one), Ok(Some(["PSA", "# 0012"])));
        assert!(certificate(&card(json!(12))).is_err());
        assert!(certificate(&json!({ "certificationNumber": "12" })).is_err());
    }

    #[test]
    fn a_number_that_another_item_has_is_told_from_one_nobody_can_say_of() {
        assert!(is_in_use(&in_use("PSA", "12"), " 12 "));
        assert!(!is_in_use(&in_use("PSA", "12"), "13"));
        assert!(!is_in_use(UNREADABLE, "12"));
    }

    #[test]
    fn what_is_on_hand_is_what_the_events_add_up_to() {
        let event = |kind: &str, payload: Value| Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: kind.into(),
            payload,
            metadata: Value::Null,
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        };
        let created = || event("inventory.item.created", json!({ "totalQuantity": 2 }));
        let adjusted = |by: Value| event("inventory.item.adjusted", json!({ "quantityDelta": by }));
        let claimed = event("inventory.item.stock-authority-claimed", json!({}));
        assert_eq!(on_hand(&[]), Some(0));
        let history = [created(), adjusted(json!(-2)), claimed];
        assert_eq!(on_hand(&history), Some(0));
        assert_eq!(on_hand(&[created(), adjusted(json!(0.5))]), None);
        assert_eq!(on_hand(&[created(), event("other", json!({}))]), None);
    }
}

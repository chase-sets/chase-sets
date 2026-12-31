//! What a listing and a seller have left beside what others claimed, for everything that takes units or makes orders.
//! Each reads behind a lock it takes, so it belongs in the transaction that stores the claim. Take the listings
//! first and the seller after them, as everyone does.

use crate::Error;
use chase_sets_event_store::{Session, Type, column};
use chase_sets_ordering_order_page_runner::{
    COUNT_CLAIMS_SQL, LOCK_CAPACITY_SQL, SEED_CAPACITY_SQL,
};
use std::collections::HashMap;

/// Every claim on a listing takes this lock, in this order.
const LOCK_QUANTITIES: &str = "\
SELECT listing_id, quantity, follows_stock
FROM ordering_listing_quantities
WHERE listing_id = ANY($1)
ORDER BY listing_id
FOR UPDATE";
/// What others claimed of these listings, each claim once however many attempts made it. No row until all
/// listings are read in, and one without a listing where nobody claimed any.
const COUNT_UNITS: &str = "\
SELECT claim.listing_id, claim.units
FROM ordering_listing_quantity_start AS start
LEFT JOIN (
  SELECT once.listing_id, sum(once.units)::integer AS units
  FROM (
    SELECT listing_id, claim_id, max(units) AS units
    FROM ordering_listing_quantity_claims
    WHERE listing_id = ANY($1)
      AND expires_at > now()
      AND claim_id <> ALL($2)
    GROUP BY listing_id, claim_id
  ) AS once
  GROUP BY once.listing_id
) AS claim ON true
WHERE start.ready_at IS NOT NULL";
const COUNT_RESERVED: &str = "\
SELECT count(DISTINCT (source_id, order_key))::integer AS reserved_count
FROM ordering_offer_order_admissions
WHERE seller_account_id = $1
  AND status = 'reserved'
  AND expires_at > now()";

/// A listing that offers fewer units than are needed, beside what others took.
#[derive(Clone, Debug, PartialEq)]
pub struct Short {
    pub listing: String,
    pub needed: i64,
    pub left: i64,
}

/// `findListingQuantityShortage`: the first listing with fewer units left than `needed` says. The claims named in
/// `own` don't count. A listing that follows its stock is Inventory's to guard, and one that is not read in yet is
/// not looked at.
pub async fn shortage(
    session: &mut Session,
    needed: &HashMap<&str, i64>,
    own: &[&str],
) -> Result<Option<Short>, Error> {
    let listings: Vec<&str> = needed.keys().copied().collect();
    let locked = session
        .query(LOCK_QUANTITIES, &[(&listings, Type::TEXT_ARRAY)])
        .await?;
    let mut offered: Vec<(&str, i32)> = Vec::new();
    for row in &locked {
        if !column::<bool>(row, 2)? {
            offered.push((column(row, 0)?, column(row, 1)?));
        }
    }
    if offered.is_empty() {
        return Ok(None);
    }
    let listings: Vec<&str> = offered.iter().map(|(listing, _)| *listing).collect();
    let of = [
        (&listings as _, Type::TEXT_ARRAY),
        (&own as _, Type::TEXT_ARRAY),
    ];
    // Read after the locks, so it has every claim made before them.
    let claimed = session.query(COUNT_UNITS, &of).await?;
    if claimed.is_empty() {
        return Ok(None);
    }
    let mut taken: HashMap<&str, i32> = HashMap::new();
    for row in &claimed {
        if let Some(listing) = column::<Option<&str>>(row, 0)? {
            taken.insert(listing, column(row, 1)?);
        }
    }
    Ok(short(needed, &offered, &taken))
}

fn short(
    needed: &HashMap<&str, i64>,
    offered: &[(&str, i32)],
    taken: &HashMap<&str, i32>,
) -> Option<Short> {
    offered.iter().find_map(|(listing, quantity)| {
        let taken = taken.get(listing).copied().unwrap_or_default();
        let left = (i64::from(*quantity) - i64::from(taken)).max(0);
        let needed = needed[listing];
        (needed > left).then(|| Short {
            listing: (*listing).to_owned(),
            needed,
            left,
        })
    })
}

/// `seedAndLockCapacityRow`: the row whose lock orders all that changes a seller's open orders, with the most they
/// want open at once.
pub async fn lock_limit(session: &mut Session, seller: &str) -> Result<Option<i64>, Error> {
    let of = [(&seller as _, Type::TEXT)];
    session.execute(SEED_CAPACITY_SQL, &of).await?;
    let limit = session.query(LOCK_CAPACITY_SQL, &of).await?;
    let limit: Option<i32> = column(limit.first().ok_or(Error::Unread)?, 0)?;
    Ok(limit.map(i64::from))
}

/// `countOpenClaims`
pub async fn open_orders(session: &mut Session, seller: &str) -> Result<i64, Error> {
    counted(session, COUNT_CLAIMS_SQL, seller).await
}

/// `countReservedOfferOrders`: the orders that offers being accepted now will become.
pub async fn reserved_places(session: &mut Session, seller: &str) -> Result<i64, Error> {
    counted(session, COUNT_RESERVED, seller).await
}

async fn counted(session: &mut Session, sql: &str, seller: &str) -> Result<i64, Error> {
    let count = session.query(sql, &[(&seller, Type::TEXT)]).await?;
    let count: i32 = column(count.first().ok_or(Error::Unread)?, 0)?;
    Ok(count.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_listing_is_short_beside_what_others_took() {
        let needed = HashMap::from([("lst_1", 2), ("lst_2", 2)]);
        let offered = [("lst_1", 5), ("lst_2", 3)];
        let short = |taken| short(&needed, &offered, &HashMap::from(taken));
        assert_eq!(short([("lst_1", 3), ("lst_2", 1)]), None);
        let left = |listing: &str, left| {
            Some(Short {
                listing: listing.into(),
                needed: 2,
                left,
            })
        };
        assert_eq!(short([("lst_1", 3), ("lst_2", 2)]), left("lst_2", 1));
        assert_eq!(short([("lst_1", 9), ("lst_2", 9)]), left("lst_1", 0));
    }
}

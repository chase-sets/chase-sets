//! What a confirm claims before it makes orders, and how that is given back when it makes none:
//! `order-source-claims.ts`, with the claims of `purchase-limits.ts`, `listing-quantity-claims.ts` and
//! `order-capacity.ts`.

use super::{
    NO_ORDERS,
    supply::{self, today},
    triage::LIMIT_REACHED,
};
use crate::{
    cancel::{Released, facts, folded, give_back, release_of},
    changes::{Maker, Stop, history, together, unknown},
};
use chase_sets_api_mounts::rows::unread;
use chase_sets_event_store::{NewEvent, Param, Session, Stored, Type, column, create_id};
use chase_sets_ordering_offer_acceptance_runner::{
    UNITS_CLAIM_MINUTES,
    order::Units,
    postgres::{CAP_SQL, CLAIM_SQL, STORE_UNITS_SQL},
};
use chase_sets_ordering_order_page_runner::{
    COUNT_CLAIMS_SQL, LOCK_CAPACITY_SQL, SEED_CAPACITY_SQL, signal, signal_stream,
};
use chase_sets_projection_runner::{js, postgres::row::node_row};
use serde_json::{Value, json};
use std::collections::HashMap;

const IN_PROGRESS: &str = "Checkout order creation is already in progress.";
pub const OF_ANOTHER: &str = "Order source identity is already claimed by another buyer account.";
const LISTING_IN_PROGRESS: &str = "Checkout confirmation for this listing is already in progress.";
/// `interruptedOrderCreationAfterSeconds`: a claim this old that nobody has locked is of a process that
/// stopped.
const INTERRUPTED_SECONDS: f64 = 60.0;

/// `getOrderSourceClaim`
const CLAIM: &str = "\
SELECT source_type, source_reference_id, buyer_account_id, order_ids, status
FROM ordering_order_source_claims
WHERE source_type = $1
  AND source_reference_id = $2";

const LOCK_IDENTITY: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";

/// `readEvidenceWindowSourceByIdentity`
const BOUND: &str = "\
SELECT 1 FROM ordering_evidence_window_sources
WHERE source_type = $1 AND source_reference_id = $2 AND buyer_account_id = $3";

const INSERT: &str = "\
INSERT INTO ordering_order_source_claims (
  source_type, source_reference_id, buyer_account_id, order_ids, status, created_at, updated_at
) VALUES ($1, $2, $3, $4::text::jsonb, 'pending', now(), now())
ON CONFLICT (source_type, source_reference_id) DO NOTHING";

/// The claim with these orders and no other.
macro_rules! owned {
    ($before:literal, $after:literal) => {
        concat!(
            $before,
            " WHERE source_type = $1 AND source_reference_id = $2 AND buyer_account_id = $3
  AND order_ids = $4::text::jsonb AND ",
            $after
        )
    };
}
const LOCK_PENDING: &str = owned!(
    "SELECT source_type FROM ordering_order_source_claims",
    "status = 'pending' FOR UPDATE"
);
/// Left alone while its owner writes behind its lock.
const LOCK_INTERRUPTED: &str = owned!(
    "SELECT source_type FROM ordering_order_source_claims",
    "status = 'pending'
  AND updated_at <= clock_timestamp() - make_interval(secs => $5) FOR UPDATE SKIP LOCKED"
);
const LOCK_COMPENSATING: &str = owned!(
    "SELECT source_type FROM ordering_order_source_claims",
    "status = 'compensating' FOR UPDATE"
);
const COMPENSATE: &str = owned!(
    "UPDATE ordering_order_source_claims SET status = 'compensating', updated_at = now()",
    "status = 'pending'"
);
const DELETE: &str = owned!(
    "DELETE FROM ordering_order_source_claims",
    "status = 'compensating'"
);

/// With the orders that were made, which may be fewer than it was claimed for.
const COMPLETE: &str = "\
UPDATE ordering_order_source_claims
SET order_ids = $4::text::jsonb,
    status = 'created',
    updated_at = now()
WHERE source_type = $1
  AND source_reference_id = $2
  AND buyer_account_id = $3
  AND status = 'pending'";

const RELEASE_CAPACITY: &str = "\
UPDATE ordering_seller_open_order_claims
SET status = 'released', released_at = now()
WHERE order_id = ANY($1) AND status = 'claimed'";
const SELLERS: &str = "\
SELECT DISTINCT seller_account_id FROM ordering_seller_open_order_claims
WHERE order_id = ANY($1) ORDER BY seller_account_id";
const DELETE_CAPACITY: &str = "\
DELETE FROM ordering_seller_open_order_claims
WHERE order_id = ANY($1) AND status = 'released'";

/// `countReservedOfferOrders`
const COUNT_RESERVED: &str = "\
SELECT count(DISTINCT (source_id, order_key))::integer AS reserved_count
FROM ordering_offer_order_admissions
WHERE seller_account_id = $1
  AND status = 'reserved'
  AND expires_at > now()";

/// `releasePurchaseLimitClaimsForFailedSource`
const DELETE_LIMITS: &str = "\
DELETE FROM ordering_listing_purchase_limit_claims
WHERE source_type = $1 AND source_reference_id = $2 AND buyer_account_id = $3
RETURNING listing_id, quantity, claimed_at::date::text AS claimed_day, status";

const INSERT_LIMIT: &str = "\
INSERT INTO ordering_listing_purchase_limit_claims (
  claim_id, source_type, source_reference_id, buyer_account_id, listing_id, quantity, status,
  claimed_at, released_at
) VALUES ($5, $1, $2, $3, $4, $6, 'pending', now(), NULL)
ON CONFLICT (source_type, source_reference_id, buyer_account_id, listing_id) DO NOTHING";
const EARLIER_LIMIT: &str = "\
SELECT quantity, status
FROM ordering_listing_purchase_limit_claims
WHERE source_type = $1
  AND source_reference_id = $2
  AND buyer_account_id = $3
  AND listing_id = $4";
const CLAIM_LIMIT: &str = "\
UPDATE ordering_listing_purchase_limit_claims
SET status = 'claimed',
    released_at = NULL
WHERE source_type = $1
  AND source_reference_id = $2
  AND buyer_account_id = $3
  AND listing_id = $4
  AND status = 'pending'";
const SEED_USAGE: &str = "\
INSERT INTO ordering_listing_purchase_limit_usage (
  buyer_account_id, listing_id, marketplace_day, day_quantity, customer_account_quantity, updated_at
) VALUES ($1, $2, $3::text::date, $4, $5, now())
ON CONFLICT (buyer_account_id, listing_id) DO NOTHING";
const NEXT_DAY: &str = "\
UPDATE ordering_listing_purchase_limit_usage
SET marketplace_day = $3::text::date,
    day_quantity = 0,
    updated_at = now()
WHERE buyer_account_id = $1
  AND listing_id = $2
  AND marketplace_day <> $3::text::date";
const TAKE_USAGE: &str = "\
UPDATE ordering_listing_purchase_limit_usage
SET day_quantity = day_quantity + $4,
    customer_account_quantity = customer_account_quantity + $4,
    updated_at = now()
WHERE buyer_account_id = $1
  AND listing_id = $2
  AND marketplace_day = $3::text::date
  AND ($5::integer IS NULL OR day_quantity + $4 <= $5)
  AND ($6::integer IS NULL OR customer_account_quantity + $4 <= $6)";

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
/// `releaseListingQuantityClaims`
const DELETE_UNITS: &str = "DELETE FROM ordering_listing_quantity_claims WHERE claim_id = ANY($1)";

/// The checkout that orders are made for, and whose it is.
#[derive(Clone, Debug, PartialEq)]
pub struct Source {
    pub kind: String,
    pub reference: String,
    pub buyer: String,
}

/// A checkout with the orders that are, or will be, made for it.
#[derive(Clone, Debug, PartialEq)]
pub struct Claim {
    pub source: Source,
    pub orders: Vec<String>,
}

/// A claim that is stored.
#[derive(Debug)]
struct Found {
    claim: Claim,
    status: String,
}

impl Source {
    fn of(&self) -> [Param<'_>; 3] {
        [
            (&self.kind, Type::TEXT),
            (&self.reference, Type::TEXT),
            (&self.buyer, Type::TEXT),
        ]
    }

    /// `assertIdentity`
    fn check(&self) -> Result<(), Stop> {
        let is_one = |id: &str| (1..=256).contains(&id.len());
        if is_one(&self.reference) && is_one(&self.buyer) {
            Ok(())
        } else {
            Err(Stop::refused("Evidence window source identity is invalid."))
        }
    }

    async fn is_bound(&self, session: &mut Session) -> Result<bool, Stop> {
        Ok(!session.query(BOUND, &self.of()).await?.is_empty())
    }

    /// A source an evidence window has bound is ordered through that window alone.
    async fn refuse_bound(&self, session: &mut Session) -> Result<(), Stop> {
        if self.is_bound(session).await? {
            let told = "Evidence window source requires admitted creation context.";
            return Err(Stop::refused(told));
        }
        Ok(())
    }

    /// Keeps a window from binding it before this transaction ends.
    async fn lock(&self, session: &mut Session) -> Result<(), Stop> {
        let identity = json!([self.kind, self.reference, self.buyer]);
        let key = format!("ordering.source:{identity}");
        session.query(LOCK_IDENTITY, &[(&key, Type::TEXT)]).await?;
        Ok(())
    }

    async fn claimed(&self, session: &mut Session) -> Result<Option<Found>, Stop> {
        let rows = session.query(CLAIM, &self.of()[..2]).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let row = Value::Object(node_row(row).map_err(|_| unread())?);
        let orders = ids(&row["order_ids"]).ok_or_else(|| Stop::refused(NO_ORDERS))?;
        let text = |name: &str| row[name].as_str().map(str::to_owned).ok_or_else(unread);
        let claim = Claim {
            source: Self {
                buyer: text("buyer_account_id")?,
                ..self.clone()
            },
            orders: orders.into_iter().map(str::to_owned).collect(),
        };
        let status = text("status")?;
        Ok(Some(Found { claim, status }))
    }
}

impl Claim {
    /// Whether the statement found the claim. `seconds` is its fifth parameter, where it has one.
    async fn run(
        &self,
        session: &mut Session,
        sql: &str,
        seconds: Option<f64>,
    ) -> Result<bool, Stop> {
        let orders = json!(self.orders).to_string();
        let mut of = self.source.of().to_vec();
        of.push((&orders, Type::TEXT));
        if let Some(seconds) = &seconds {
            of.push((seconds, Type::FLOAT8));
        }
        Ok(session.execute(sql, &of).await? > 0)
    }

    /// `lockPendingOrderSourceClaim`: all that a confirm writes is written behind this lock, so one that
    /// lost its claim to a retry writes nothing more.
    async fn hold(&self, session: &mut Session) -> Result<(), Stop> {
        if self.run(session, LOCK_PENDING, None).await? {
            Ok(())
        } else {
            Err(Stop::refused(IN_PROGRESS))
        }
    }

    /// `claimedOrderStreamStatus`: how many of its orders there are, and how many of those are its own.
    async fn made(&self, session: &mut Session) -> Result<(usize, usize), Stop> {
        let Source {
            kind,
            reference,
            buyer,
        } = &self.source;
        let (mut all, mut own) = (0, 0);
        for order in &self.orders {
            let history = history(session, &format!("ordering.order-{order}")).await?;
            let mut latest = history.iter().rev();
            let created = latest.find(|event| event.kind == "ordering.order.created");
            let is_own = created.is_some_and(|event| {
                let made = &event.payload;
                made["sourceType"] == **kind
                    && made["sourceReferenceId"] == **reference
                    && made["buyerAccountId"] == **buyer
            });
            if folded(history)?.known {
                all += 1;
                own += usize::from(is_own);
            }
        }
        Ok((all, own))
    }

    /// Whether every one of its orders was made for it.
    async fn is_made(&self, session: &mut Session) -> Result<bool, Stop> {
        let all = self.orders.len();
        Ok(self.made(session).await? == (all, all))
    }
}

impl Found {
    /// `completedOrderSourceResult`: whether all of its orders were made, which is then recorded.
    async fn is_complete(&self, session: &mut Session) -> Result<bool, Stop> {
        if self.status != "pending" {
            return Ok(self.status == "created");
        }
        let is_made = self.claim.is_made(session).await?;
        if is_made {
            complete(session, &self.claim).await?;
        }
        Ok(is_made)
    }

    fn refuse_another(&self, buyer: &str) -> Result<(), Stop> {
        if self.claim.source.buyer == buyer {
            Ok(())
        } else {
            Err(Stop::refused(OF_ANOTHER))
        }
    }
}

/// The orders a claim names, unless it names none or something that is no id.
fn ids(orders: &Value) -> Option<Vec<&str>> {
    let ids = orders.as_array()?.iter();
    let ids = ids.map(|id| id.as_str().filter(|id| !js::trim(id).is_empty()));
    ids.collect::<Option<Vec<_>>>()
        .filter(|ids| !ids.is_empty())
}

/// `findCheckoutOrderIds`: the orders this buyer has of the checkout.
pub async fn orders(session: &mut Session, source: &Source) -> Result<Vec<String>, Stop> {
    let Some(Found { claim, status }) = source.claimed(session).await? else {
        return Ok(Vec::new());
    };
    let is_made = claim.source == *source
        && (status == "created" || status == "pending" && claim.is_made(session).await?);
    Ok(if is_made { claim.orders } else { Vec::new() })
}

/// The orders an earlier confirm of this checkout made. One that was interrupted before it made any is
/// undone, so this one can start.
pub async fn earlier(
    session: &mut Session,
    source: &Source,
    maker: &Maker,
) -> Result<Option<Vec<String>>, Stop> {
    source.check()?;
    source.refuse_bound(session).await?;
    let mut found = source.claimed(session).await?;
    if let Some(Found { claim, status }) = &found
        && status == "compensating"
        && claim.source == *source
    {
        finish(session, claim, maker).await?;
        found = source.claimed(session).await?;
    }
    let Some(found) = found else {
        return Ok(None);
    };
    found.refuse_another(&source.buyer)?;
    if found.is_complete(session).await? {
        return Ok(Some(found.claim.orders));
    }
    give_up(session, &found.claim, Some(INTERRUPTED_SECONDS), maker).await?;
    if source.claimed(session).await?.is_some() {
        return Err(Stop::refused(IN_PROGRESS));
    }
    Ok(None)
}

/// `claimOrderSource`: the orders of a confirm that was first, where one was.
pub async fn claim(session: &mut Session, claim: &Claim) -> Result<Option<Vec<String>>, Stop> {
    let source = &claim.source;
    let first = together(session, async |session| {
        source.lock(session).await?;
        source.refuse_bound(session).await?;
        if claim.run(session, INSERT, None).await? {
            return Ok(None);
        }
        let first = source.claimed(session).await?;
        let lost = "Order source claim conflict could not be resolved.";
        let first = first.ok_or_else(|| Stop::refused(lost))?;
        first.refuse_another(&source.buyer)?;
        Ok(Some(first))
    });
    match first.await? {
        None => Ok(None),
        Some(first) if first.is_complete(session).await? => Ok(Some(first.claim.orders)),
        Some(_) => Err(Stop::refused(IN_PROGRESS)),
    }
}

/// `completeOrderSourceClaimInTransaction`: `made` has the orders there are.
async fn complete(session: &mut Session, made: &Claim) -> Result<(), Stop> {
    if made.run(session, COMPLETE, None).await? {
        return Ok(());
    }
    // Another confirm may have been first with the same.
    match made.source.claimed(session).await? {
        Some(found) if found.status == "created" && found.claim == *made => Ok(()),
        _ => Err(Stop::refused("Order source claim could not be completed.")),
    }
}

/// Stores the orders with their completed claim, all or none. What its buyer took of the listings that are
/// left out, and the units of the orders that are not made, are given back with that.
pub async fn store(
    session: &mut Session,
    claim: &Claim,
    orders: &[(String, [NewEvent; 2])],
    left_out: &[String],
    maker: &Maker,
) -> Result<Vec<Stored>, Stop> {
    let made = Claim {
        source: claim.source.clone(),
        orders: orders.iter().map(|(order, _)| order.clone()).collect(),
    };
    let streams = made
        .orders
        .iter()
        .map(|order| format!("ordering.order-{order}"));
    let streams: Vec<String> = streams.collect();
    let next = streams.iter().zip(orders);
    let next: Vec<_> = next
        .map(|(stream, (_, events))| (&stream[..], 0, &events[..]))
        .collect();
    let not_made = claim.orders.iter().filter(|it| !made.orders.contains(it));
    let not_made: Vec<&String> = not_made.collect();
    let stored = together(session, async |session| {
        claim.hold(session).await?;
        if !left_out.is_empty() {
            let Source {
                kind,
                reference,
                buyer,
            } = &claim.source;
            release_of(session, [kind, reference, buyer], left_out).await?;
        }
        if !not_made.is_empty() {
            let orders = [(&not_made as _, Type::TEXT_ARRAY)];
            session.execute(DELETE_UNITS, &orders).await?;
        }
        let stored = maker.append_all(session, &next).await?;
        complete(session, &made).await?;
        Ok(stored)
    });
    let stored = stored.await?;
    maker.tell(&stored);
    Ok(stored)
}

/// `compensatePendingOrderSourceClaim`: gives back what a claim without orders took. One that is not the
/// caller's own is left alone until it is `seconds` old.
pub async fn give_up(
    session: &mut Session,
    claim: &Claim,
    seconds: Option<f64>,
    maker: &Maker,
) -> Result<(), Stop> {
    let source = &claim.source;
    let lock = if seconds.is_some() {
        LOCK_INTERRUPTED
    } else {
        LOCK_PENDING
    };
    let given_up = together(session, async |session| {
        if !is_without_orders(session, claim, lock, seconds).await? {
            return Ok(());
        }
        let mut released = Vec::new();
        for row in &session.query(DELETE_LIMITS, &source.of()).await? {
            if column::<&str>(row, 3)? == "claimed" {
                released.push(Released::read(row)?);
            }
        }
        give_back(session, &source.buyer, released).await?;
        let orders = [(&claim.orders as _, Type::TEXT_ARRAY)];
        session.execute(DELETE_UNITS, &orders).await?;
        session.execute(RELEASE_CAPACITY, &orders).await?;
        claim.run(session, COMPENSATE, None).await?;
        Ok(())
    });
    given_up.await?;
    finish(session, claim, maker).await
}

/// Locks a claim, where there is still one that made nothing and no evidence window has it.
async fn is_without_orders(
    session: &mut Session,
    claim: &Claim,
    lock: &str,
    seconds: Option<f64>,
) -> Result<bool, Stop> {
    claim.source.lock(session).await?;
    Ok(claim.run(session, lock, seconds).await?
        && claim.made(session).await?.0 == 0
        && !claim.source.is_bound(session).await?)
}

/// `finishOrderSourceCompensation`: the released orders name their sellers until each is told.
async fn finish(session: &mut Session, claim: &Claim, maker: &Maker) -> Result<(), Stop> {
    let stored = together(session, async |session| {
        let mut stored = Vec::new();
        if !is_without_orders(session, claim, LOCK_COMPENSATING, None).await? {
            return Ok(stored);
        }
        let orders = [(&claim.orders as _, Type::TEXT_ARRAY)];
        for seller in &session.query(SELLERS, &orders).await? {
            stored.extend(tell(session, column(seller, 0)?, maker).await?);
        }
        session.execute(DELETE_CAPACITY, &orders).await?;
        claim.run(session, DELETE, None).await?;
        Ok(stored)
    });
    maker.tell(&stored.await?);
    Ok(())
}

/// `reconcileAndSignalSellerCapacity`: says whether a seller is at their limit of open orders, where that
/// has changed.
async fn tell(session: &mut Session, seller: &str, maker: &Maker) -> Result<Vec<Stored>, Stop> {
    let is_full = match lock_cap(session, seller).await? {
        Some(cap) => counted(session, COUNT_CLAIMS_SQL, seller).await? >= cap,
        None => false,
    };
    let stream = signal_stream(seller);
    let said = facts(history(session, &stream).await?);
    let next = signal(&said, seller, is_full).map_err(|_| unknown())?;
    let Some((kind, payload)) = next else {
        return Ok(Vec::new());
    };
    let event = NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    };
    maker
        .append(session, &stream, said.len() as i64, &event)
        .await
}

/// `seedAndLockCapacityRow`: the row whose lock orders all that changes a seller's open orders.
async fn lock_cap(session: &mut Session, seller: &str) -> Result<Option<i32>, Stop> {
    session
        .execute(SEED_CAPACITY_SQL, &[(&seller, Type::TEXT)])
        .await?;
    let cap = session
        .query(LOCK_CAPACITY_SQL, &[(&seller, Type::TEXT)])
        .await?;
    Ok(column(cap.first().ok_or_else(unread)?, 0)?)
}

async fn counted(session: &mut Session, sql: &str, seller: &str) -> Result<i32, Stop> {
    let count = session.query(sql, &[(&seller, Type::TEXT)]).await?;
    Ok(column(count.first().ok_or_else(unread)?, 0)?)
}

/// `claimSellerOrderCapacity`: whether these orders fit within what the seller has open at once.
pub async fn capacity(
    session: &mut Session,
    claim: &Claim,
    seller: &str,
    orders: &[String],
    maker: &Maker,
) -> Result<bool, Stop> {
    let cap = session.query(CAP_SQL, &[(&seller, Type::TEXT)]).await?;
    let cap: Option<Option<i32>> = cap.first().map(|cap| column(cap, 0)).transpose()?;
    let is_capped = cap.flatten().is_some();
    let fits = together(session, async |session| {
        claim.hold(session).await?;
        // A seller without a limit is not locked. One set later counts these orders too.
        let cap = if is_capped {
            lock_cap(session, seller).await?
        } else {
            None
        };
        if let Some(cap) = cap {
            let open = counted(session, COUNT_CLAIMS_SQL, seller).await?;
            let reserved = counted(session, COUNT_RESERVED, seller).await?;
            if i64::from(open) + i64::from(reserved) + orders.len() as i64 > i64::from(cap) {
                return Ok(false);
            }
        }
        for order in orders {
            let of = [(order as _, Type::TEXT), (&seller as _, Type::TEXT)];
            session.execute(CLAIM_SQL, &of).await?;
        }
        Ok(true)
    });
    let fits = fits.await?;
    if fits && is_capped {
        let stored = together(session, async |session| tell(session, seller, maker).await);
        maker.tell(&stored.await?);
    }
    Ok(fits)
}

/// `claimCheckoutListingQuantities`: the units of every order, which count until Marketplace has counted
/// the order. One listing that offers too few refuses the checkout, whoever sells it.
pub async fn units(
    session: &mut Session,
    claim: &Claim,
    units: &[Units],
    titles: &HashMap<String, String>,
) -> Result<(), Stop> {
    let rows: Value = units
        .iter()
        .map(|units| units.row(&claim.source.reference))
        .collect();
    let rows = rows.to_string();
    let claimed = together(session, async |session| {
        claim.hold(session).await?;
        if let Some(listing) = short(session, claim, units).await? {
            let title = titles.get(&listing).ok_or_else(unread)?;
            let told = format!("Not enough active supply is available for {title}.");
            return Err(Stop::Refused(told));
        }
        let row = [
            (&rows as _, Type::TEXT),
            (&UNITS_CLAIM_MINUTES as _, Type::INT4),
        ];
        session.execute(STORE_UNITS_SQL, &row).await?;
        Ok(())
    });
    claimed.await
}

/// `findListingQuantityShortage`: the first listing that offers fewer than these units, beside what others
/// claimed. One that follows its stock is Inventory's to guard, and one not read in yet is not looked at.
async fn short(
    session: &mut Session,
    claim: &Claim,
    units: &[Units],
) -> Result<Option<String>, Stop> {
    let mut needed: HashMap<&str, i64> = HashMap::new();
    for one in units {
        *needed.entry(&one.listing).or_default() += one.count;
    }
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
    // Read after the locks, so it has every claim made before them.
    let of = [
        (&listings as _, Type::TEXT_ARRAY),
        (&claim.orders as _, Type::TEXT_ARRAY),
    ];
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
    let is_short = |(listing, quantity): &&(&str, i32)| {
        let taken = taken.get(listing).copied().unwrap_or_default();
        needed[listing] > (i64::from(*quantity) - i64::from(taken)).max(0)
    };
    Ok(offered
        .iter()
        .find(is_short)
        .map(|(listing, _)| (*listing).to_owned()))
}

/// `claimPlanPurchaseLimitUsage`: takes these units of each listing from what its buyer may have.
/// `units` are in the order everyone takes them.
pub async fn limits(
    session: &mut Session,
    claim: &Claim,
    units: &[(String, i32)],
    holds: &[&str],
) -> Result<(), Stop> {
    let claimed = together(session, async |session| {
        claim.hold(session).await?;
        for (listing, units) in units {
            limit(session, &claim.source, listing, *units, holds).await?;
        }
        Ok(())
    });
    claimed.await
}

async fn limit(
    session: &mut Session,
    source: &Source,
    listing: &str,
    units: i32,
    holds: &[&str],
) -> Result<(), Stop> {
    let Some(limits) = supply::limits(session, listing, holds).await? else {
        return Ok(());
    };
    if limits.order.is_some_and(|most| i64::from(units) > most) {
        return Err(Stop::refused(LIMIT_REACHED));
    }
    let id = create_id("opl");
    let [kind, reference, buyer] = source.of();
    let claim = [
        kind,
        reference,
        buyer,
        (&listing, Type::TEXT),
        (&id, Type::TEXT),
        (&units, Type::INT4),
    ];
    if session.execute(INSERT_LIMIT, &claim).await? == 0 {
        let earlier = session.query(EARLIER_LIMIT, &claim[..4]).await?;
        if let Some(earlier) = earlier.first()
            && column::<&str>(earlier, 1)? == "claimed"
            && column::<i32>(earlier, 0)? == units
        {
            return Ok(());
        }
        return Err(Stop::refused(LISTING_IN_PROGRESS));
    }
    let Source {
        kind,
        reference,
        buyer,
    } = source;
    let (of_day, in_all) = supply::usage(session, [buyer, listing, kind, reference]).await?;
    let limit = |most: Option<i64>| most.map(i32::try_from).transpose().map_err(|_| unread());
    let (most_of_day, most) = (limit(limits.day)?, limit(limits.customer)?);
    let day = today();
    let used: [Param<'_>; 5] = [
        (buyer, Type::TEXT),
        (&listing, Type::TEXT),
        (&day, Type::TEXT),
        (&of_day, Type::INT4),
        (&in_all, Type::INT4),
    ];
    session.execute(SEED_USAGE, &used).await?;
    session.execute(NEXT_DAY, &used[..3]).await?;
    let taken: [Param<'_>; 3] = [
        (&units, Type::INT4),
        (&most_of_day, Type::INT4),
        (&most, Type::INT4),
    ];
    let taken = [&used[..3], &taken[..]].concat();
    if session.execute(TAKE_USAGE, &taken).await? == 0 {
        return Err(Stop::refused(LIMIT_REACHED));
    }
    session.execute(CLAIM_LIMIT, &claim[..4]).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_claim_names_its_orders() {
        assert_eq!(
            ids(&json!(["ord_1", "ord_2"])),
            Some(vec!["ord_1", "ord_2"])
        );
        for wrong in [json!(null), json!([]), json!(["ord_1", " "]), json!([1])] {
            assert_eq!(ids(&wrong), None, "{wrong}");
        }
    }

    #[test]
    fn a_source_has_ids_of_a_length_a_window_can_bind() {
        let is_one = |reference: &str, buyer: &str| {
            let source = Source {
                kind: "buy-now".into(),
                reference: reference.into(),
                buyer: buyer.into(),
            };
            source.check().is_ok()
        };
        assert!(is_one("chk_1", "acc_1") && is_one(&"c".repeat(256), "acc_1"));
        assert!(!is_one("", "acc_1") && !is_one("chk_1", ""));
        // Counted in bytes.
        assert!(!is_one(&"\u{e9}".repeat(129), "acc_1"));
    }
}

//! What an extension is to read of a seller's orders next: `claimHistory` of `tcgplayer-orders/read-model/history.ts`, and
//! when that comes before other work (`read-model/sales-before-changes.ts`). Few orders wait to ship, so they are
//! listed often and read first, however long the rest takes.

use super::{ABSORBS, flag};
use crate::{
    Row, column,
    connector::{Refusal, grants, skus::Scope},
    count, iso,
    manual::bind::Said,
    millis, read_on, text,
};
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_event_store::Session;
use serde_json::{Value, json};

/// `leaseMs` and `newOrdersMs`
pub const LEASE_MS: i64 = 90_000;
pub const AGAIN_MS: i64 = 300_000;
/// How much longer than its lease a read that is not answered keeps others away.
const LONGER_MS: i64 = 60_000;
/// `recordingMs`
pub const RECORDING_MS: i64 = 600_000;

/// How far reading the orders has come, which nobody changes meanwhile.
pub const SCAN: &str = "SELECT scan_id::text,status,due_at,lease::text,page_offset,listing,total,rescan_at,new_orders_due_at,new_orders_offset FROM channel_order_history_scans WHERE connection_id=$1 AND account_id=$2 FOR UPDATE";
pub const ASK: &str = "INSERT INTO channel_order_history_scans (connection_id,account_id,scan_id,status,due_at,last_attempt)
       VALUES ($1,$2,$3,'permission',$4,$4)
       ON CONFLICT(connection_id) DO UPDATE SET status='permission',lease=NULL,due_at=$4,rescan_at=$4,last_attempt=$4,
         new_orders_read=false";
/// The order that is read next: one that waits to ship before all others, and of those only when the list is whole.
pub const NEXT: &str = "SELECT order_number FROM channel_order_history_members
        WHERE connection_id=$1 AND scan_id=$2 AND NOT checked AND NOT missing AND (new_order OR NOT $3)
        ORDER BY new_order DESC,failures,order_number LIMIT 1";
/// The connection's turn, if nobody has it.
pub const TURN: &str = "INSERT INTO channel_connector_dispatch_windows(connection_id,pairing_id,reservation_id,nonce,cooldown_ms,not_before,completed)
     VALUES($1,$2,'history:'||$3::text,$3::uuid,10000,$4,false)
     ON CONFLICT(connection_id) DO UPDATE SET pairing_id=$2,reservation_id=EXCLUDED.reservation_id,
       nonce=EXCLUDED.nonce,cooldown_ms=10000,not_before=$4,completed=false
     WHERE channel_connector_dispatch_windows.not_before<=$5 RETURNING nonce";
pub const TAKE: &str = "INSERT INTO channel_order_history_scans(connection_id,account_id,scan_id,lease,pairing_id,status,due_at,last_attempt,requested_order,asks_shipping)
     VALUES($1,$2,$3,$4,$5,'importing',$6,$7,$8,$15)
     ON CONFLICT(connection_id) DO UPDATE SET lease=$4,pairing_id=$5,due_at=$6,last_attempt=$7,
       status=CASE WHEN $12 THEN channel_order_history_scans.status ELSE 'importing' END,scan_id=$3,
       requested_order=$8,page_offset=$9,listing=$10,new_orders_requested=$13,asks_shipping=$15,
       new_orders_read=channel_order_history_scans.new_orders_read AND NOT $13 AND NOT ($11 AND EXISTS (
         -- A new pass forgets the roster of the last one, so an order on it that was never read ends the list.
         SELECT 1 FROM channel_order_history_members m WHERE m.connection_id=$1
           AND m.scan_id=channel_order_history_scans.scan_id AND m.new_order AND NOT m.checked)),
       new_orders_due_at=CASE WHEN $13 THEN $14 ELSE channel_order_history_scans.new_orders_due_at END,
       total=CASE WHEN $10 THEN NULL ELSE channel_order_history_scans.total END,
       checked=CASE WHEN $10 THEN 0 ELSE channel_order_history_scans.checked END,
       page_failures=CASE WHEN $11 THEN 0 ELSE channel_order_history_scans.page_failures END,
       page_gap=CASE WHEN $11 THEN false ELSE channel_order_history_scans.page_gap END,
       last_list_total=CASE WHEN $11 THEN NULL ELSE channel_order_history_scans.last_list_total END";
pub const BOUND: &str = "SELECT seller_digest,mismatch_at FROM channel_tcgplayer_seller_bindings WHERE connection_id=$1";
/// `salesReadBeforeChanges`: whether an order of the last minutes is still to be read or recorded.
pub const SALES_FIRST: &str = "SELECT (
         s.connection_id IS NULL
         OR ((s.new_orders_due_at IS NULL OR s.new_orders_due_at<=$2)
           AND (s.due_at<=$2 OR (s.lease IS NULL AND NOT s.listing AND s.total IS NULL)))
         OR (s.new_orders_requested AND (s.new_orders_due_at IS NULL OR s.new_orders_due_at>$2))
         OR (s.status NOT IN ('sign-in','wrong-seller','permission') AND EXISTS (
           SELECT 1 FROM channel_order_history_members m
           WHERE m.connection_id=s.connection_id AND m.scan_id=s.scan_id AND m.new_order AND NOT m.checked AND NOT m.missing))
         OR EXISTS (
           SELECT 1 FROM channel_order_observations o
           WHERE o.connection_id=a.connection_id AND o.state IN ('pending','processing') AND o.received_at>$3)
       ) AS waits
     FROM channel_order_absorption a
     LEFT JOIN channel_order_history_scans s ON s.connection_id=a.connection_id AND s.account_id=a.account_id
     WHERE a.connection_id=$1 AND a.absorb_from IS NOT NULL";
/// `newOrderReadDue`
pub const NEW_DUE: &str = "SELECT s.connection_id IS NULL
         OR ((s.new_orders_due_at IS NULL OR s.new_orders_due_at<=$3)
           AND (s.due_at<=$3 OR (s.lease IS NULL AND NOT s.listing AND s.total IS NULL)))
         OR (s.due_at<=$3 AND EXISTS (
           SELECT 1 FROM channel_order_history_members m
           WHERE m.connection_id=s.connection_id AND m.scan_id=s.scan_id AND m.new_order AND NOT m.checked AND NOT m.missing))
       AS new_order
     FROM (SELECT 1) AS one
     LEFT JOIN channel_order_history_scans s ON s.connection_id=$1 AND s.account_id=$2";

/// What the extension can do beyond reading orders.
#[derive(Clone, Copy, Debug)]
pub struct Can {
    /// List only the orders that wait to ship.
    pub new_orders: bool,
    /// Tell how one is to be sent.
    pub shipping: bool,
}

/// How far reading the orders has come.
#[derive(Clone, Debug)]
struct Scan {
    id: String,
    status: String,
    due: i64,
    is_leased: bool,
    offset: i64,
    is_listing: bool,
    has_total: bool,
    rescan: Option<i64>,
    new_due: Option<i64>,
    new_offset: i64,
}

impl Scan {
    fn of(row: &Row) -> Result<Self, Failed> {
        let is = |name: &str| column(row, name)?.as_bool().ok_or_else(rows::unread);
        let has = |name: &str| column(row, name).map(|value| !value.is_null());
        let at = |name: &str| match column(row, name)? {
            Value::Null => Ok(None),
            _ => millis(text(row, name)?).map(Some),
        };
        Ok(Self {
            id: text(row, "scan_id")?.to_owned(),
            status: text(row, "status")?.to_owned(),
            due: millis(text(row, "due_at")?)?,
            is_leased: has("lease")?,
            offset: count(row, "page_offset")?,
            is_listing: is("listing")?,
            has_total: has("total")?,
            rescan: at("rescan_at")?,
            new_due: at("new_orders_due_at")?,
            new_offset: count(row, "new_orders_offset")?,
        })
    }

    /// A pass that is over: nothing is listed until the next one.
    fn is_idle(&self) -> bool {
        !self.is_listing && !self.has_total
    }

    /// An hour between two passes keeps no new order waiting. A read that is not answered does, as long as its lease.
    fn lists_new(&self, now: i64) -> bool {
        self.new_due.is_none_or(|due| due <= now)
            && (self.due <= now || !self.is_leased && self.is_idle())
    }

    /// Whether the next pass is not to begin yet.
    fn rests(&self, now: i64) -> bool {
        self.is_idle() && self.rescan.is_some_and(|at| at > now)
    }
}

async fn scan(db: &mut Session, of: Scope<'_>) -> Result<Option<Scan>, Failed> {
    let of = [of.connection, of.account].map(Said::from);
    let scan = read_on(db, SCAN, &Said::all(&of)).await?;
    scan.first().map(Scan::of).transpose()
}

/// Keeps that the seller has yet to let the extension read orders.
pub async fn asks(db: &mut Session, of: Scope<'_>, at: &str) -> Result<(), Refusal> {
    let scan = scan(db, of).await?;
    if scan.is_none_or(|scan| scan.status != "permission") {
        let id = grants::uuid()?;
        let params = [of.connection, of.account, &id, at].map(Said::from);
        db.query(ASK, &Said::all(&params)).await?;
    }
    Ok(())
}

/// The next list or order, with the connection's turn to read it. None where nothing is due, or somebody else has the
/// turn.
pub async fn next(
    db: &mut Session,
    of: Scope<'_>,
    can: Can,
    at: &str,
) -> Result<Option<Value>, Refusal> {
    let now = millis(at)?;
    let scan = scan(db, of).await?;
    let new = scan
        .as_ref()
        .filter(|scan| can.new_orders && scan.lists_new(now));
    let (mut order, mut kept) = (None, scan.as_ref());
    if let Some(scan) = scan.as_ref().filter(|_| new.is_none()) {
        if scan.due > now {
            return Ok(None);
        }
        let params = [of.connection, &scan.id, flag(scan.is_listing)].map(Said::from);
        let waits = read_on(db, NEXT, &Said::all(&params)).await?;
        if let Some(row) = waits.first() {
            order = Some(text(row, "order_number")?.to_owned());
        } else if scan.rests(now) {
            return Ok(None);
        } else if !scan.is_listing {
            kept = None;
        }
    }
    let lease = grants::uuid()?;
    let until = now + LEASE_MS;
    let closed = iso(until + LONGER_MS)?;
    let params = [of.connection, of.pairing, &lease, &closed, at].map(Said::from);
    if db.query(TURN, &Said::all(&params)).await?.is_empty() {
        return Ok(None);
    }
    // How an order is sent is asked only while its sale is recorded here, so nothing else tells an address.
    let absorbs = match can.shipping {
        true => read_on(db, ABSORBS, &Said::all(&[of.connection.into()])).await?,
        false => Vec::new(),
    };
    let asks_shipping = match absorbs.first() {
        Some(absorbs) => !column(absorbs, "absorb_from")?.is_null(),
        None => false,
    };
    let (id, offset) = match kept {
        Some(scan) => (scan.id.clone(), scan.offset),
        None => (grants::uuid()?, 0),
    };
    let (ends, again, from) = (iso(until)?, iso(now + AGAIN_MS)?, offset.to_string());
    let params = [
        Said::from(of.connection),
        Said::from(of.account),
        Said::from(&*id),
        Said::from(&*lease),
        Said::from(of.pairing),
        Said::from(&*ends),
        Said::from(at),
        Said(order.as_deref()),
        Said::from(&*from),
        Said::from(flag(kept.is_none_or(|scan| scan.is_listing))),
        Said::from(flag(kept.is_none())),
        // A pass that is over stays so while new orders are read into it.
        Said::from(flag(kept.is_some_and(Scan::is_idle))),
        Said::from(flag(new.is_some())),
        // That the list was asked for counts, whether it is answered or not.
        Said::from(&*again),
        Said::from(flag(asks_shipping)),
    ];
    db.query(TAKE, &Said::all(&params)).await?;
    let mut work = json!({
        "lease": lease,
        "expiresAt": until,
        "scanId": id,
        "offset": new.map_or(offset, |scan| scan.new_offset),
        "orderNumber": order,
        // The extension reads no order of another seller's.
        "seller": seller(db, of.connection).await?,
    });
    if new.is_some() {
        work["newOrders"] = true.into();
    } else if asks_shipping && order.is_some() {
        work["shipping"] = true.into();
    }
    Ok(Some(work))
}

/// `readTcgplayerSellerBinding`: whose inventory the connection was found to be, or null before that is known.
pub async fn seller(db: &mut Session, connection: &str) -> Result<Value, Failed> {
    let bound = read_on(db, BOUND, &Said::all(&[connection.into()])).await?;
    let bound = bound.first().map(|row| column(row, "seller_digest"));
    Ok(bound.transpose()?.cloned().unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_000;

    fn scan() -> Scan {
        Scan {
            id: "s".into(),
            status: "importing".into(),
            due: NOW,
            is_leased: false,
            offset: 0,
            is_listing: false,
            has_total: false,
            rescan: None,
            new_due: None,
            new_offset: 0,
        }
    }

    #[test]
    fn new_orders_wait_for_a_read_but_not_for_the_next_pass() {
        let later = |scan: Scan| Scan {
            due: NOW + 1,
            ..scan
        };
        assert!(scan().lists_new(NOW));
        assert!(later(scan()).lists_new(NOW));
        let leased = Scan {
            is_leased: true,
            ..scan()
        };
        assert!(!later(leased.clone()).lists_new(NOW));
        assert!(leased.lists_new(NOW));
        for open in [
            Scan {
                is_listing: true,
                ..scan()
            },
            Scan {
                has_total: true,
                ..scan()
            },
        ] {
            assert!(!later(open.clone()).lists_new(NOW));
            assert!(open.lists_new(NOW));
        }
        for (due, lists) in [(NOW, true), (NOW + 1, false)] {
            let listed = Scan {
                new_due: Some(due),
                ..scan()
            };
            assert_eq!(listed.lists_new(NOW), lists);
        }
    }

    #[test]
    fn a_pass_that_is_over_rests() {
        let rests = |rescan, is_listing| {
            let scan = Scan {
                rescan,
                is_listing,
                ..scan()
            };
            scan.rests(NOW)
        };
        assert!(rests(Some(NOW + 1), false));
        assert!(!rests(Some(NOW + 1), true));
        assert!(!rests(Some(NOW), false));
        assert!(!rests(None, false));
    }
}

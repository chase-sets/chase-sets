//! What keeps a seller's TCGplayer listings from changing, in the seller's words:
//! `outbound-sync/domain/staged-hold.ts` over `readSellerHolds` of `api/staged-holds.ts`, and what keeps a
//! quantity from going up, `tcgplayer-orders/read-model/raise-hold.ts`.

use crate::{
    Row, column, count, iso, manual::bind::Said, millis, read_on, refused, text, texts, unkept,
};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_channels_desired_state_runner::awaiting::parse;
use chase_sets_event_store::{Pool, Session, now};
use http::StatusCode;
use serde_json::{Value, json};
use std::cmp::Reverse;

pub const STAGED: &str =
    "SELECT o.last_rejection_code AS reason, count(DISTINCT o.listing_id)::int AS listings,
       CASE WHEN o.last_rejection_code='staged-session' THEN c.connection_id END AS reconnect_id
     FROM channel_connections c JOIN channel_outbound_operations o USING (connection_id)
     WHERE c.account_id=$1 AND c.provider_key='tcgplayer' AND c.status='active'
       AND ($2::text IS NULL OR c.connection_id=$2)
       AND o.status IN ('pending','in-flight') AND o.last_rejection_code = ANY($3::text[])
     GROUP BY o.last_rejection_code, reconnect_id ORDER BY reconnect_id";

pub const UNCONFIRMED: &str = "WITH stopped AS MATERIALIZED (
    SELECT lane.connection_id,lane.channel_listing_id,lane.revision,lane.blocked_operation_id,lane.blocked_reason,
      lane.blocked_at,link.listing_id,link.external_listing_id,link.publish_state,link.last_desired_state_sequence,
      EXISTS (SELECT 1 FROM channel_outbound_operations AS pending
        WHERE pending.connection_id=lane.connection_id AND pending.channel_listing_id=lane.channel_listing_id
          AND pending.status='pending') AS pending,
      EXISTS (SELECT 1 FROM channel_outbound_operations AS newer
        WHERE newer.connection_id=lane.connection_id AND newer.channel_listing_id=lane.channel_listing_id
          AND newer.status='pending' AND (newer.operation_origin='repush'
            OR newer.source_desired_state_sequence>blocked.source_desired_state_sequence)) AS newer
    FROM channel_outbound_lanes AS lane
    JOIN channel_outbound_operations AS blocked ON blocked.operation_id=lane.blocked_operation_id
    JOIN channel_connections AS connection ON connection.connection_id=lane.connection_id
      AND connection.provider_key='tcgplayer' AND connection.status='active'
    JOIN channels_channel_listing_links AS link ON link.connection_id=lane.connection_id
      AND link.channel_listing_id=lane.channel_listing_id
    WHERE lane.blocked_operation_id IS NOT NULL
      AND ($1::text IS NULL OR connection.account_id=$1) AND ($2::text IS NULL OR connection.connection_id=$2)
  ), tried AS (
    SELECT operation.connection_id,operation.channel_listing_id,count(*)::int AS tries
    FROM channel_outbound_operations AS operation
    JOIN stopped ON stopped.connection_id=operation.connection_id
      AND stopped.channel_listing_id=operation.channel_listing_id
      AND stopped.last_desired_state_sequence=operation.source_desired_state_sequence
    WHERE operation.status='failed' AND operation.terminal_reason='outcome-unknown'
    GROUP BY operation.connection_id,operation.channel_listing_id
  )
     SELECT CASE WHEN COALESCE(tried.tries,0)<$3 THEN 'checking' ELSE 'unconfirmed' END AS reason,
       count(*)::int AS listings,
       COALESCE((array_agg(DISTINCT fact.item_title) FILTER (WHERE fact.item_title IS NOT NULL))[1:3],'{}') AS titles
     FROM stopped
     LEFT JOIN tried ON tried.connection_id=stopped.connection_id
       AND tried.channel_listing_id=stopped.channel_listing_id
     LEFT JOIN channels_listing_publication_facts AS fact ON fact.listing_id=stopped.listing_id
     WHERE stopped.blocked_reason='outcome-unknown' AND (stopped.newer OR (stopped.blocked_reason='outcome-unknown' AND stopped.publish_state<>'blocked'))
     GROUP BY reason ORDER BY reason";

/// `unconfirmedChanges.tries`
pub const TRIES: i64 = 3;

/// The connections with quantities that wait to go up.
pub const RAISES: &str = "SELECT o.connection_id, count(DISTINCT o.listing_id)::int AS listings
     FROM channel_connections c JOIN channel_outbound_operations o USING (connection_id)
     WHERE c.account_id=$1 AND c.provider_key='tcgplayer' AND c.status='active'
       AND ($2::text IS NULL OR c.connection_id=$2)
       AND o.status='pending' AND o.last_rejection_code=$3
     GROUP BY o.connection_id ORDER BY o.connection_id";

pub const READING: &str = "SELECT a.absorb_from IS NOT NULL AS enabled, COALESCE(s.new_orders_read AND ($2::timestamptz IS NULL OR s.new_orders_due_at>$2::timestamptz),false) AS orders_read,
         EXISTS (SELECT 1 FROM channel_order_history_members m
           WHERE m.connection_id=s.connection_id AND m.scan_id=s.scan_id AND m.new_order AND NOT m.checked) AS detail_unread
       FROM channel_order_absorption a
       LEFT JOIN channel_order_history_scans s ON s.connection_id=a.connection_id AND s.account_id=a.account_id
       WHERE a.connection_id=$1";

pub const UNRECORDED: &str = "SELECT DISTINCT line->>'skuId' AS sku
       FROM channel_order_observations o
       LEFT JOIN LATERAL jsonb_array_elements(o.record->'lines') AS line ON true
       WHERE o.connection_id=$1 AND o.record->>'kind' IS DISTINCT FROM 'summary'
         AND (o.state IN ('pending','processing','gap') OR o.order_reference IN (
           -- Only the seller knows whether their stock already leaves this sale out.
           SELECT order_reference FROM channel_order_attention
           WHERE connection_id=$1 AND reason='tcgplayer-order-in-snapshot-interval' AND resolved_at IS NULL))";

/// `heldRaiseReason`
pub const RAISE_HELD: &str = "staged-raise-held";

/// `overdueMs`: a list of the orders that wait to ship is not taken as read once it is due for this long.
pub const OVERDUE: i64 = 900_000;

const UNKEPT: &str = "private, no-store";

/// `StagedHoldReason`, with what it means and what happens next.
struct Reason {
    code: &'static str,
    means: &'static str,
    next: &'static str,
}

const fn reason(code: &'static str, means: &'static str, next: &'static str) -> Reason {
    Reason { code, means, next }
}

const AGAIN: &str = "We'll retry automatically.";

/// In the order of `stagedHoldReasons`.
const REASONS: [Reason; 14] = [
    reason(
        "unavailable",
        "Chase Sets couldn't check TCGplayer inventory.",
        AGAIN,
    ),
    reason(
        "signIn",
        "TCGplayer needs you to sign in.",
        "Sign in to TCGplayer. Automatic retries can take up to 6 hours while the connector is running.",
    ),
    reason(
        "overflow",
        "Your TCGplayer inventory is over the automatic sync limit of 100,000 listings or a 16 MiB inventory export.",
        "Inventories above this limit stay unchanged rather than being partially applied. No action is needed.",
    ),
    reason(
        "incomplete",
        "Chase Sets couldn't verify all TCGplayer listings.",
        "No partial inventory will be used. We'll retry automatically.",
    ),
    reason(
        "batch",
        "There are too many changes to send together safely.",
        AGAIN,
    ),
    reason(
        "unlinked",
        "Chase Sets can't create new listings on TCGplayer yet.",
        "We'll check again for a matching listing. Other listings can sync.",
    ),
    reason(
        "absent",
        "Chase Sets couldn't match a listing on TCGplayer.",
        "Check your listings on TCGplayer.",
    ),
    reason(
        "pending",
        "These listings already have changes waiting in TCGplayer Staged that Chase Sets didn't make.",
        "Review pending changes on TCGplayer. Chase Sets won't overwrite them.",
    ),
    reason(
        "invalid",
        "A listing has an invalid price or quantity.",
        "Check your listing price and quantity.",
    ),
    reason(
        "changed",
        "The connected seller or listing details changed.",
        "We'll check again automatically.",
    ),
    reason(
        "duplicate",
        "Two Chase Sets listings are linked to the same TCGplayer item.",
        "Review your listings in Chase Sets.",
    ),
    reason(
        "session",
        "Your TCGplayer connector lost its connection to Chase Sets.",
        "Reconnect the TCGplayer connector.",
    ),
    reason(
        "lease",
        "There wasn't enough time to check inventory safely.",
        AGAIN,
    ),
    reason(
        "liveSnapshot",
        "Chase Sets needs a recent read of your TCGplayer Live inventory before changing these listings.",
        "We'll read it again automatically while the connector is running.",
    ),
];

/// `connectionWideStagedHolds`: nothing at all is sent.
const FOR_ALL: [&str; 4] = ["overflow", "incomplete", "signIn", "unavailable"];

/// `sellerReasons`: what only the seller can clear.
const SELLERS: [&str; 9] = [
    "signIn",
    "session",
    "pending",
    "invalid",
    "absent",
    "duplicate",
    "unconfirmed",
    "sales-off",
    "sale-unrecorded",
];

pub struct Hold {
    pub reason: String,
    pub is_sellers: bool,
    pub listings: i64,
    pub told: Value,
}

impl Hold {
    /// The same, with what it is for before the rest.
    pub fn named(&self) -> Value {
        let mut named = json!({ "reason": self.reason });
        for (name, value) in self.told.as_object().into_iter().flatten() {
            named[name] = value.clone();
        }
        named
    }
}

fn hold(reason: &str, listings: i64, summary: String, next: String) -> Hold {
    Hold {
        reason: reason.into(),
        is_sellers: SELLERS.contains(&reason),
        listings,
        told: json!({ "heldListings": listings, "summary": summary, "nextAction": next }),
    }
}

fn on_hold(listings: i64) -> String {
    format!("{} on hold.", counted(listings))
}

fn counted(listings: i64) -> String {
    let plural = if listings == 1 { "" } else { "s" };
    format!("{listings} listing{plural}")
}

/// `mapStagedHold`
fn staged(reason: &Reason, listings: i64, reconnect: Option<&str>) -> Hold {
    let Reason { code, means, next } = reason;
    let scope = match FOR_ALL.contains(code) {
        true => "All automatic TCGplayer inventory changes are paused.".to_owned(),
        false => on_hold(listings),
    };
    let mut hold = hold(code, listings, format!("{scope} {means}"), (*next).into());
    if let Some(id) = reconnect.filter(|id| !id.is_empty()) {
        hold.told["reconnectId"] = id.into();
    }
    if matches!(*code, "duplicate" | "invalid") {
        hold.told["reviewListings"] = true.into();
    }
    hold
}

/// `unconfirmedHold`
fn unconfirmed(reason: &str, listings: i64, titles: &[&str]) -> Hold {
    let held = on_hold(listings);
    if reason == "checking" {
        return hold(
            reason,
            listings,
            format!("{held} TCGplayer didn't confirm Chase Sets' last change."),
            "We'll check your Live inventory and continue automatically.".into(),
        );
    }
    let more = listings - titles.len() as i64;
    let mut named: Vec<String> = titles.iter().map(|title| (*title).to_owned()).collect();
    if !named.is_empty() && more > 0 {
        named.push(format!("{more} more"));
    }
    let named = match named.is_empty() {
        true => String::new(),
        false => format!(" {}.", named.join(", ")),
    };
    let which = if listings == 1 {
        "this listing"
    } else {
        "these listings"
    };
    hold(
        reason,
        listings,
        format!("{held} TCGplayer still hasn't confirmed Chase Sets' last change.{named}"),
        format!("Check {which} on TCGplayer. We'll keep trying once a day."),
    )
}

/// `RaiseHoldReason`: why no quantity of a connection may go up.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Raise {
    SalesOff,
    OrdersUnread,
    SaleUnrecorded,
}

impl Raise {
    /// What the connection's own orders say, or none when they are read as they should be.
    fn of(reading: Option<&Row>) -> Result<Option<Self>, Failed> {
        let Some(row) = reading else {
            return Ok(Some(Self::SalesOff));
        };
        let is = |name| column(row, name).map(|value| *value == Value::Bool(true));
        Ok(if !is("enabled")? {
            Some(Self::SalesOff)
        } else if !is("orders_read")? || is("detail_unread")? {
            Some(Self::OrdersUnread)
        } else {
            None
        })
    }

    /// `raiseHold`
    fn told(self, listings: i64) -> Hold {
        let held = counted(listings);
        let (reason, summary, next) = match self {
            Self::SalesOff => (
                "sales-off",
                format!(
                    "Turn on automatic sales so Chase Sets can raise the quantity of {held} on TCGplayer."
                ),
                "Lower quantities and price changes still go out.",
            ),
            Self::OrdersUnread => (
                "orders-unread",
                format!(
                    "Chase Sets can't raise the quantity of {held} on TCGplayer until it can read your TCGplayer orders."
                ),
                "Keep the browser with the Chase Sets extension open, up to date and signed in to TCGplayer.",
            ),
            Self::SaleUnrecorded => (
                "sale-unrecorded",
                format!(
                    "Chase Sets can't raise the quantity of {held} on TCGplayer until a sale made there is recorded."
                ),
                "Check your TCGplayer orders under automatic sales.",
            ),
        };
        hold(reason, listings, summary, next.into())
    }
}

/// `readRaiseHold`, as the seller's page asks it.
async fn raise(db: &Pool, connection: &str) -> Result<Option<Raise>, Failed> {
    let since = iso(millis(&now())? - OVERDUE)?;
    let binds = [Bind::Text(connection), Bind::Text(&since)];
    let reading = rows::all(db, READING, &binds).await?;
    if let Some(reason) = Raise::of(reading.first())? {
        return Ok(Some(reason));
    }
    let lines = rows::all(db, UNRECORDED, &binds[..1]).await?;
    Ok((!lines.is_empty()).then_some(Raise::SaleUnrecorded))
}

/// What keeps quantities of a connection from going up: all of them, or those of some SKUs.
#[derive(Debug, PartialEq)]
pub struct Held(Option<Vec<String>>);

impl Held {
    /// `readRaiseHold`, where how long ago the orders were read does not count.
    pub async fn of(db: &mut Session, connection: &str) -> Result<Option<Self>, Failed> {
        Self::read(db, connection, None).await
    }

    /// The same at a time, when orders that should have been read long ago no longer count as read.
    pub async fn since(
        db: &mut Session,
        connection: &str,
        at: &str,
    ) -> Result<Option<Self>, Failed> {
        let since = iso(millis(at)? - OVERDUE)?;
        Self::read(db, connection, Some(&since)).await
    }

    pub const fn of_all() -> Self {
        Self(None)
    }

    #[cfg(test)]
    pub fn of_skus(skus: &[&str]) -> Self {
        Self(Some(skus.iter().map(|sku| (*sku).to_owned()).collect()))
    }

    pub const fn is_of_all(&self) -> bool {
        self.0.is_none()
    }

    async fn read(
        db: &mut Session,
        connection: &str,
        since: Option<&str>,
    ) -> Result<Option<Self>, Failed> {
        let binds = [Said::from(connection), Said(since)];
        let reading = read_on(db, READING, &Said::all(&binds)).await?;
        if Raise::of(reading.first())?.is_some() {
            return Ok(Some(Self(None)));
        }
        let lines = read_on(db, UNRECORDED, &Said::all(&binds[..1])).await?;
        if lines.is_empty() {
            return Ok(None);
        }
        // A line that names no SKU may be of any listing.
        let skus = lines
            .iter()
            .map(|line| text(line, "sku").map(str::to_owned));
        Ok(Some(Self(skus.collect::<Result<_, _>>().ok())))
    }

    /// Whether it is about this listing at TCGplayer.
    pub fn is_of(&self, external: &str) -> bool {
        let Some(skus) = &self.0 else {
            return true;
        };
        let sku = sku_of(external).unwrap_or_default();
        skus.iter().any(|held| held == sku)
    }

    /// The same of one whose name there may be of no SKU. Then only what holds all of them is about it.
    pub fn names(&self, external: &str) -> bool {
        self.0.is_none() || sku_of(external).is_some() && self.is_of(external)
    }
}

/// `skuOf`
fn sku_of(external: &str) -> Option<&str> {
    let (key, _) = parse(external)?;
    let sku = key.strip_prefix("product:").unwrap_or(key);
    let is_sku =
        !sku.is_empty() && !sku.starts_with('0') && sku.bytes().all(|b| b.is_ascii_digit());
    is_sku.then_some(sku)
}

/// `readRaiseHolds`. One that has ended is told no more, although its changes still wait to be sent.
async fn raises(db: &Pool, account: &str, id: Option<&str>) -> Result<Vec<Hold>, Failed> {
    let (whose, any) = (Bind::Text(account), Bind::Maybe(id));
    let waiting = rows::all(db, RAISES, &[whose, any, Bind::Text(RAISE_HELD)]).await?;
    let mut told = Vec::new();
    for row in &waiting {
        if let Some(reason) = raise(db, text(row, "connection_id")?).await? {
            told.push(reason.told(count(row, "listings")?));
        }
    }
    Ok(told)
}

/// `GET /connections/sync/holds`
pub async fn sellers(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    if query.has_nameless() || query.names().next().is_some() {
        let refusal = refused(StatusCode::BAD_REQUEST, "invalid_request");
        return Ok(unkept(refusal, UNKEPT));
    }
    let holds = keeping(db, account, None).await?.into_iter();
    let items: Vec<Value> = holds.map(|hold| hold.told).collect();
    Ok(unkept(Answer::ok(json!({ "items": items })), UNKEPT))
}

/// `readSellerHolds`, of every connection of the account or of one.
pub async fn keeping(db: &Pool, account: &str, id: Option<&str>) -> Result<Vec<Hold>, Failed> {
    let codes: Vec<String> = REASONS
        .iter()
        .map(|reason| format!("staged-{}", reason.code))
        .collect();
    let codes: Vec<&str> = codes.iter().map(String::as_str).collect();
    let (whose, any) = (Bind::Text(account), Bind::Maybe(id));
    let found = rows::all(db, STAGED, &[whose, any, Bind::Texts(&codes)]).await?;
    let stopped = rows::all(db, UNCONFIRMED, &[whose, any, Bind::Whole(TRIES)]).await?;
    in_order(&found, &stopped, raises(db, account, id).await?)
}

/// `readStagedHolds`: the first thing that stops changes of a connection, with how many listings it stops.
pub async fn first(db: &Pool, account: &str, connection: &str) -> Result<Option<String>, Failed> {
    let codes = REASONS
        .each_ref()
        .map(|reason| format!("staged-{}", reason.code));
    let codes: Vec<&str> = codes.iter().map(String::as_str).collect();
    let of = [
        Bind::Text(account),
        Bind::Text(connection),
        Bind::Texts(&codes),
    ];
    let found = rows::all(db, STAGED, &of).await?;
    let holds = in_order(&found, &[], Vec::new())?;
    Ok(holds
        .first()
        .map(|hold| format!("{}:{}", hold.reason, hold.listings)))
}

/// What the seller has to clear, then what keeps quantities from going up and stops nothing else, then the rest.
fn in_order(found: &[Row], stopped: &[Row], raises: Vec<Hold>) -> Result<Vec<Hold>, Failed> {
    let mut holds = Vec::new();
    for reason in &REASONS {
        for row in found {
            if text(row, "reason")?.strip_prefix("staged-") == Some(reason.code) {
                let reconnect = row.get("reconnect_id").and_then(Value::as_str);
                holds.push(staged(reason, count(row, "listings")?, reconnect));
            }
        }
    }
    for row in stopped {
        let titles = row.get("titles").map(texts).unwrap_or_default();
        holds.push(unconfirmed(
            text(row, "reason")?,
            count(row, "listings")?,
            &titles,
        ));
    }
    holds.sort_by_key(|hold| (!hold.is_sellers, Reverse(hold.listings)));
    let sellers = holds.iter().filter(|hold| hold.is_sellers).count();
    holds.splice(sellers..sellers, raises);
    Ok(holds)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(rows: Value) -> Vec<Row> {
        let rows = rows.as_array().unwrap();
        let rows = rows.iter().map(|row| row.as_object().unwrap().clone());
        rows.collect()
    }

    #[test]
    fn what_only_the_seller_can_clear_comes_first() {
        let found = rows(json!([
            { "reason": "staged-session", "listings": 2, "reconnect_id": "chn_2" },
            { "reason": "staged-session", "listings": 4, "reconnect_id": "chn_1" },
            { "reason": "staged-batch", "listings": 9, "reconnect_id": null },
            { "reason": "staged-duplicate", "listings": 1, "reconnect_id": null },
            { "reason": "staged-unavailable", "listings": 9, "reconnect_id": null },
        ]));
        let stopped = rows(json!([
            { "reason": "checking", "listings": 1, "titles": ["Charizard"] },
            { "reason": "unconfirmed", "listings": 5, "titles": ["A", "B", "C"] },
        ]));
        let raises = vec![Raise::SalesOff.told(1), Raise::OrdersUnread.told(20)];
        let told = in_order(&found, &stopped, raises).unwrap();
        let said: Vec<&str> = told
            .iter()
            .map(|hold| hold.told["summary"].as_str().unwrap())
            .collect();
        let wanted = [
            "5 listings on hold. TCGplayer still hasn't confirmed Chase Sets' last change. A, B, C, 2 more.",
            "4 listings on hold. Your TCGplayer connector lost its connection to Chase Sets.",
            "2 listings on hold. Your TCGplayer connector lost its connection to Chase Sets.",
            "1 listing on hold. Two Chase Sets listings are linked to the same TCGplayer item.",
            "Turn on automatic sales so Chase Sets can raise the quantity of 1 listing on TCGplayer.",
            "Chase Sets can't raise the quantity of 20 listings on TCGplayer until it can read your TCGplayer orders.",
            "All automatic TCGplayer inventory changes are paused. Chase Sets couldn't check TCGplayer inventory.",
            "9 listings on hold. There are too many changes to send together safely.",
            "1 listing on hold. TCGplayer didn't confirm Chase Sets' last change.",
        ];
        assert_eq!(said, wanted);
        assert_eq!(told[1].told["reconnectId"], "chn_1");
        assert_eq!(told[3].told["reviewListings"], true);
        assert_eq!(told[4].told.as_object().unwrap().len(), 3);
        assert_eq!(
            (told[4].reason.as_str(), told[4].is_sellers),
            ("sales-off", true)
        );
        assert_eq!(
            (told[5].reason.as_str(), told[5].is_sellers),
            ("orders-unread", false)
        );
        let raises = vec![Raise::SaleUnrecorded.told(2)];
        let told = in_order(&found[2..3], &[], raises).unwrap();
        assert_eq!(told.len(), 2);
        assert_eq!(told[1].listings, 9);
    }

    #[test]
    fn the_first_reason_no_quantity_may_go_up_is_told() {
        let reading = |enabled: bool, read: bool, unread: bool| {
            let row = json!({ "enabled": enabled, "orders_read": read, "detail_unread": unread });
            Raise::of(row.as_object()).unwrap()
        };
        assert_eq!(Raise::of(None).unwrap(), Some(Raise::SalesOff));
        for (row, reason) in [
            ((false, true, false), Some(Raise::SalesOff)),
            ((false, false, true), Some(Raise::SalesOff)),
            ((true, false, false), Some(Raise::OrdersUnread)),
            ((true, true, true), Some(Raise::OrdersUnread)),
            ((true, true, false), None),
        ] {
            assert_eq!(reading(row.0, row.1, row.2), reason, "{row:?}");
        }
        assert!(Raise::of(json!({ "enabled": true }).as_object()).is_err());
    }

    #[test]
    fn a_change_nobody_confirmed_names_its_listings() {
        for (listings, titles, summary, next) in [
            (1, vec![], "change.", "Check this listing on"),
            (1, vec!["A"], "change. A.", "Check this listing on"),
            (
                2,
                vec!["A", "B"],
                "change. A, B.",
                "Check these listings on",
            ),
            (
                2,
                vec!["A"],
                "change. A, 1 more.",
                "Check these listings on",
            ),
            (2, vec![], "change.", "Check these listings on"),
        ] {
            let told = unconfirmed("unconfirmed", listings, &titles).told;
            assert!(told["summary"].as_str().unwrap().ends_with(summary));
            assert!(told["nextAction"].as_str().unwrap().starts_with(next));
        }
    }
}

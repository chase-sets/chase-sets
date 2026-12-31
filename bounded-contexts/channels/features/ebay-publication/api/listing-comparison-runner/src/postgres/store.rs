//! When each listing is looked at next and what the last look found
//! (`read-model/outside-changes.ts`). The statements are the incumbent's, with every value
//! given a type.
use crate::compare::{Listing, Sales, Verdict, Wanted};
use chase_sets_channels_outbound_operations_runner::{
    offer::{Price, text},
    safe_integer,
    stock::{Ledger, Unexplained, weigh},
};
use chase_sets_projection_runner::postgres::{Error, Handler};
use chrono::{DateTime, Utc};
use serde_json::Value;
use tokio_postgres::{Row, types::FromSql};

const MINUTE: f64 = 60.0;
/// How often a listing is looked at, in seconds.
pub(crate) const EVERY: f64 = 360.0 * MINUTE;
/// Something found is looked at again before anyone is told, and so is a listing that was
/// just being changed.
pub(crate) const AGAIN: f64 = 15.0 * MINUTE;
/// eBay asked for fewer calls.
pub(crate) const LIMITED: f64 = 60.0 * MINUTE;
/// Listings of one seller in one pass.
pub(crate) const PER_PASS: i64 = 50;

pub(crate) const FOLLOW: &str = "INSERT INTO channels_ebay_listing_looks(connection_id,external_listing_id,variation)
     SELECT sale.connection_id,sale.external_listing_id,sale.variation FROM channels_ebay_sale_links sale
     WHERE sale.ended_at IS NULL AND NOT EXISTS (SELECT 1 FROM channels_ebay_listing_looks look WHERE look.connection_id=sale.connection_id AND look.external_listing_id=sale.external_listing_id
  AND look.variation=sale.variation)
     ON CONFLICT DO NOTHING";
pub(crate) const CLAIM: &str = "WITH due AS (
       SELECT look.connection_id,look.external_listing_id,look.variation,look.due_at,sale.account_id
       FROM channels_ebay_listing_looks look JOIN channels_ebay_sale_links sale ON look.connection_id=sale.connection_id AND look.external_listing_id=sale.external_listing_id
  AND look.variation=sale.variation
       JOIN channels_channel_listing_links link ON link.connection_id=sale.connection_id
  AND link.listing_id=sale.listing_id AND link.external_listing_id=sale.external_listing_id
  AND link.external_offer_id IS NOT NULL AND sale.ended_at IS NULL AND link.publish_state IN ('published','failed','delisted')
       JOIN channel_connections connection ON connection.connection_id=sale.connection_id
         AND connection.provider_key='ebay' AND connection.environment=$1 AND connection.status='active'
       WHERE look.due_at<=now()),
     picked AS (SELECT * FROM due WHERE connection_id=(SELECT connection_id FROM due ORDER BY due_at,connection_id LIMIT 1)
       ORDER BY due_at,external_listing_id,variation LIMIT $2)
     UPDATE channels_ebay_listing_looks look SET due_at=now()+make_interval(secs=>$3) FROM picked
     WHERE look.connection_id=picked.connection_id AND look.external_listing_id=picked.external_listing_id
       AND look.variation=picked.variation AND look.due_at<=now()
     RETURNING look.connection_id AS \"connectionId\",look.external_listing_id AS \"externalListingId\",look.variation,
       picked.account_id AS \"accountId\"";
pub(crate) const LOOK_AGAIN: &str = "UPDATE channels_ebay_listing_looks SET due_at=now()+make_interval(secs=>$4) WHERE connection_id=$1 AND external_listing_id=$2 AND variation=$3";
pub(crate) const PAUSE: &str = "UPDATE channels_ebay_listing_looks SET due_at=greatest(due_at,now()+make_interval(secs=>$2)) WHERE connection_id=$1";
pub(crate) const LOOK: &str = "SELECT sale.connection_id AS \"connectionId\",sale.external_listing_id AS \"externalListingId\",sale.variation,
       sale.account_id AS \"accountId\",sale.listing_id AS \"listingId\",sale.inventory_item_id AS \"inventoryItemId\",
       link.channel_listing_id AS \"channelListingId\",link.external_offer_id AS \"externalOfferId\",
       EXISTS (SELECT 1 FROM channel_outbound_operations operation
  WHERE operation.connection_id=link.connection_id AND operation.channel_listing_id=link.channel_listing_id
    AND operation.status IN ('pending','in-flight')) AS busy,link.publish_state IN ('published','delisted') AS sent,
       CASE WHEN link.last_desired_state_hash IS NOT NULL THEN link.last_desired_payload END AS payload,
       event.event_id AS \"eventId\",event.stream_id AS \"streamId\",event.stream_version::text AS \"streamVersion\",
       event.global_position::text AS \"globalPosition\",event.occurred_at AS \"occurredAt\"
     FROM channels_ebay_sale_links sale JOIN channels_channel_listing_links link ON link.connection_id=sale.connection_id
  AND link.listing_id=sale.listing_id AND link.external_listing_id=sale.external_listing_id
  AND link.external_offer_id IS NOT NULL AND sale.ended_at IS NULL
     LEFT JOIN event_store_events event ON event.stream_id='channels.channel-listing-'||link.channel_listing_id
       AND event.stream_version=link.last_desired_state_sequence
       AND event.event_type='channels.channel-listing.desired-state-changed'
     WHERE sale.connection_id=$1 AND sale.external_listing_id=$2 AND sale.variation=$3";
pub(crate) const SALES: &str = "SELECT sale.sold_base AS base,sale.unexplained,sale.unexplained_since AS since,line.*,now() AS now
     FROM channels_ebay_sale_links sale CROSS JOIN LATERAL (
       SELECT coalesce(sum(quantity) FILTER (WHERE later AND dealt_with AND variation IS NOT NULL),0)::int AS counted,
         coalesce(sum(coalesce(quantity,1)) FILTER (WHERE later AND NOT dealt_with),0)::int AS open,
         coalesce(sum(coalesce(quantity,1)) FILTER (WHERE NOT later AND NOT dealt_with),0)::int AS earlier
       FROM (SELECT quantity,variation,sold_at>=coalesce(sale.sold_from,sale.sales_from) AS later,
           checked_at IS NOT NULL OR state='recorded' AS dealt_with
         FROM channels_ebay_order_lines WHERE connection_id=$1 AND external_listing_id=$2
           AND (variation=$3 OR variation IS NULL) AND NOT cancelled) found) line
     WHERE sale.connection_id=$1 AND sale.external_listing_id=$2 AND sale.variation=$3 AND sale.ended_at IS NULL";
/// A listing whose facts are not here has no stock that is known.
pub(crate) const KNOWN: &str =
    "SELECT 1 FROM channels_listing_publication_facts WHERE listing_id=$1";
pub(crate) const SAME: &str = "UPDATE channels_ebay_listing_looks SET compared_at=now(),finding=NULL,found_at=NULL,confirmed=false,answer=NULL,wanted_hash=NULL,observed=NULL,wanted=NULL WHERE connection_id=$1 AND external_listing_id=$2 AND variation=$3";
/// Sent again and still different is a new finding.
pub(crate) const FOUND: &str = "UPDATE channels_ebay_listing_looks SET compared_at=now(),finding=$4,wanted_hash=$5,observed=$6::text::jsonb,wanted=$7::text::jsonb,
       found_at=CASE WHEN (finding IS NOT DISTINCT FROM $4 AND answer IS DISTINCT FROM 'restore') THEN found_at ELSE now() END,confirmed=(finding IS NOT DISTINCT FROM $4 AND answer IS DISTINCT FROM 'restore'),
       answer=CASE WHEN (finding IS NOT DISTINCT FROM $4 AND answer IS DISTINCT FROM 'restore') THEN answer END,
       due_at=CASE WHEN (finding IS NOT DISTINCT FROM $4 AND answer IS DISTINCT FROM 'restore') THEN due_at ELSE now()+make_interval(secs=>$8) END
     WHERE connection_id=$1 AND external_listing_id=$2 AND variation=$3 RETURNING confirmed";
pub(crate) const FORGET: &str = "UPDATE channels_ebay_listing_looks SET finding=NULL,found_at=NULL,confirmed=false,answer=NULL,wanted_hash=NULL,observed=NULL,wanted=NULL WHERE connection_id=$1 AND external_listing_id=$2 AND variation=$3";
pub(crate) const CHECK: &str = "SELECT state FROM channels_ebay_listing_checks WHERE binding_id=$1";

fn get<'a, T: FromSql<'a>>(row: &'a Row, name: &str) -> Result<T, Error> {
    row.try_get(name).map_err(|_| Error::State)
}

/// A listing on eBay as its rows are named (`EbayListingKey`).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct Key {
    pub connection: String,
    pub external: String,
    pub variation: String,
}

/// The listings one seller has due, whose account that is.
pub(crate) struct Due {
    pub account: String,
    pub connection: String,
    pub keys: Vec<Key>,
}

/// Starts looking at listings that became managed since the last pass.
pub(crate) async fn follow(handler: &Handler<'_>) -> Result<(), Error> {
    handler.run(FOLLOW, &[]).await?;
    Ok(())
}

/// The listings of one seller to look at now. A pass that dies leaves them for their next
/// regular look.
pub(crate) async fn claim(handler: &Handler<'_>, environment: &str) -> Result<Option<Due>, Error> {
    let rows = handler
        .rows(CLAIM, &[&environment, &PER_PASS, &EVERY])
        .await?;
    let Some(first) = rows.first() else {
        return Ok(None);
    };
    let keys = rows.iter().map(|row| {
        Ok(Key {
            connection: get(row, "connectionId")?,
            external: get(row, "externalListingId")?,
            variation: get(row, "variation")?,
        })
    });
    Ok(Some(Due {
        account: get(first, "accountId")?,
        connection: get(first, "connectionId")?,
        keys: keys.collect::<Result<_, Error>>()?,
    }))
}

/// Has these listings looked at again after so many seconds.
pub(crate) async fn look_again<'a>(
    handler: &Handler<'_>,
    keys: impl IntoIterator<Item = &'a Key>,
    seconds: f64,
) -> Result<(), Error> {
    for key in keys {
        let binds = [&key.connection, &key.external, &key.variation];
        handler
            .run(LOOK_AGAIN, &[binds[0], binds[1], binds[2], &seconds])
            .await?;
    }
    Ok(())
}

/// Leaves one seller's listings alone for a while.
pub(crate) async fn pause(handler: &Handler<'_>, connection: &str) -> Result<(), Error> {
    handler.run(PAUSE, &[&connection, &LIMITED]).await?;
    Ok(())
}

/// `EbayListingLook`, as far as a look needs it.
#[derive(Debug, Clone)]
pub(crate) struct Look {
    pub key: Key,
    pub listing: String,
    pub item: String,
    pub offer: String,
    /// A change is on its way to eBay, so what eBay shows now says nothing.
    pub busy: bool,
    /// What Chase Sets last wanted has reached eBay.
    pub sent: bool,
    /// What that is, not read yet: eBay is asked first, as in the incumbent.
    pub desired: Option<Value>,
}

/// None for a listing Chase Sets does not manage any more.
pub(crate) async fn look(handler: &Handler<'_>, key: &Key) -> Result<Option<Look>, Error> {
    let binds = [&key.connection, &key.external, &key.variation];
    let rows = handler.rows(LOOK, &[binds[0], binds[1], binds[2]]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let payload: Option<Value> = get(row, "payload")?;
    let event: Option<String> = get(row, "eventId")?;
    let desired = payload.filter(|payload| event.is_some() && !payload.is_null());
    Ok(Some(Look {
        key: key.clone(),
        listing: get(row, "listingId")?,
        item: get(row, "inventoryItemId")?,
        offer: get(row, "externalOfferId")?,
        busy: get(row, "busy")?,
        sent: get(row, "sent")?,
        desired,
    }))
}

impl Look {
    /// What eBay is compared with.
    pub fn compared(&self) -> Result<Listing, Error> {
        Ok(Listing {
            external: self.key.external.clone(),
            variation: self.key.variation.clone(),
            sent: self.sent,
            wanted: self.desired.as_ref().map(wanted).transpose()?,
        })
    }
}

/// What the listing's last desired state asks of eBay.
fn wanted(payload: &Value) -> Result<Wanted, Error> {
    let hash = text(&payload["desiredStateHash"]).ok_or(Error::State)?;
    if payload["intent"] == "delist" {
        return Ok(Wanted {
            price: None,
            quantity: 0,
            hash,
        });
    }
    let draft = &payload["draft"];
    let price = &draft["price"];
    Ok(Wanted {
        price: Some(Price {
            minor: safe_integer(&price["amountMinor"]).ok_or(Error::State)?,
            currency: text(&price["currency"]).ok_or(Error::State)?,
        }),
        quantity: safe_integer(&draft["quantity"]).ok_or(Error::State)?,
        hash,
    })
}

/// What eBay's own count says of a listing's sales, without changing what is kept of them
/// (`readEbaySales`). None for a listing Chase Sets does not manage any more.
pub(crate) async fn sales(
    handler: &Handler<'_>,
    key: &Key,
    sold: Option<i64>,
) -> Result<Option<Sales>, Error> {
    let binds = [&key.connection, &key.external, &key.variation];
    let rows = handler.rows(SALES, &[binds[0], binds[1], binds[2]]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let count = |name: &str| get::<i32>(row, name).map(i64::from);
    let unexplained: Option<i32> = get(row, "unexplained")?;
    let since: Option<DateTime<Utc>> = get(row, "since")?;
    let now: DateTime<Utc> = get(row, "now")?;
    let ledger = Ledger {
        base: count("base")?,
        counted: count("counted")?,
        open: count("open")?,
        unexplained: unexplained
            .filter(|quantity| *quantity != 0)
            .zip(since)
            .map(|(quantity, since)| Unexplained {
                quantity: quantity.into(),
                since: since.timestamp_millis(),
            }),
    };
    let weighed = weigh(ledger, sold, now.timestamp_millis());
    Ok(Some(Sales {
        unread: weighed.unread + count("earlier")?,
        known: weighed.known,
    }))
}

/// Whether anything here says what this listing offers.
pub(crate) async fn known(handler: &Handler<'_>, listing: &str) -> Result<bool, Error> {
    Ok(!handler.rows(KNOWN, &[&listing]).await?.is_empty())
}

/// Keeps what a look found. True once two looks in a row found the same, which is when anyone
/// is told: a change on its way in either direction looks like someone else's until it arrives.
pub(crate) async fn keep(
    handler: &Handler<'_>,
    key: &Key,
    verdict: &Verdict,
    hash: Option<&str>,
) -> Result<bool, Error> {
    let binds = [&key.connection, &key.external, &key.variation];
    let (fingerprint, hash, observed, wanted) = match verdict {
        Verdict::Unclear => return Ok(false),
        Verdict::Same => {
            handler.run(SAME, &[binds[0], binds[1], binds[2]]).await?;
            return Ok(false);
        }
        Verdict::Different {
            fingerprint,
            observed,
            wanted,
        } => {
            let [observed, wanted] = [observed, wanted].map(|values| values.json().to_string());
            (fingerprint, hash, Some(observed), Some(wanted))
        }
        Verdict::Ended(fingerprint) | Verdict::Relisted(fingerprint) => {
            (fingerprint, None, None, None)
        }
    };
    let kept = handler
        .rows(
            FOUND,
            &[
                binds[0],
                binds[1],
                binds[2],
                fingerprint,
                &hash,
                &observed,
                &wanted,
                &AGAIN,
            ],
        )
        .await?;
    kept.first().map_or(Ok(false), |row| get(row, "confirmed"))
}

/// Forgets what was found of a listing.
pub(crate) async fn forget(
    handler: &Handler<'_>,
    [connection, external, variation]: [&String; 3],
) -> Result<(), Error> {
    handler
        .run(FORGET, &[connection, external, variation])
        .await?;
    Ok(())
}

/// Whether a check of this seller's listings runs now.
pub(crate) async fn checking(handler: &Handler<'_>, binding: &str) -> Result<bool, Error> {
    let rows = handler.rows(CHECK, &[&binding]).await?;
    let state: Option<String> = rows.first().map(|row| get(row, "state")).transpose()?;
    Ok(state.as_deref() == Some("checking"))
}

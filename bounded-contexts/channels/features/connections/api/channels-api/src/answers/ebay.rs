//! What a seller answers to a change somebody made on eBay itself, and to a listing that ended there:
//! `settleDifferences` of `ebay-publication/api/outside-changes.ts`. The last look at eBay is what is
//! answered; nobody looks again for it.

use super::{
    Choice, Difference, INVALID, Stop,
    sending::{self, Names, Wanted},
};
use crate::{Row, column, configuration::Which, digest, ebay, read_on, text};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Param, Pool, Session, Type};
use serde_json::{Value, json};

/// The listing a seller answers about, as the last look left it.
pub const FOUND: &str = r#"SELECT sale.connection_id AS "connectionId",sale.external_listing_id AS "externalListingId",sale.variation,
       look.answer,look.found_at::text AS "foundAt"
     FROM channels_ebay_sale_links sale JOIN channel_connections connection ON connection.connection_id=sale.connection_id
  AND connection.account_id=sale.account_id AND connection.provider_key='ebay' AND connection.status<>'disconnected' JOIN channels_channel_listing_links link ON link.connection_id=sale.connection_id
  AND link.listing_id=sale.listing_id AND link.external_listing_id=sale.external_listing_id
  AND link.external_offer_id IS NOT NULL AND sale.ended_at IS NULL
     JOIN channels_ebay_listing_looks look ON look.connection_id=sale.connection_id AND look.external_listing_id=sale.external_listing_id
  AND look.variation=sale.variation AND look.confirmed
       AND look.wanted_hash=link.last_desired_state_hash
     WHERE sale.account_id=$1 AND sale.connection_id=$2 AND link.channel_listing_id=$3 AND look.finding=$4
       AND look.wanted_hash=$5"#;

pub const LISTED: &str = r#"SELECT sale.connection_id AS "connectionId",sale.external_listing_id AS "externalListingId",sale.variation,
       sale.account_id AS "accountId",sale.listing_id AS "listingId",sale.inventory_item_id AS "inventoryItemId",
       link.channel_listing_id AS "channelListingId",link.external_offer_id AS "externalOfferId",
       EXISTS (SELECT 1 FROM channel_outbound_operations operation
  WHERE operation.connection_id=link.connection_id AND operation.channel_listing_id=link.channel_listing_id
    AND operation.status IN ('pending','in-flight')) AS busy,link.publish_state IN ('published','delisted') AS sent,
       CASE WHEN link.last_desired_state_hash IS NOT NULL THEN link.last_desired_payload END AS payload,
       event.event_id AS "eventId",event.stream_id AS "streamId",event.stream_version::text AS "streamVersion",
       event.global_position::text AS "globalPosition",event.occurred_at AS "occurredAt"
     FROM channels_ebay_sale_links sale JOIN channels_channel_listing_links link ON link.connection_id=sale.connection_id
  AND link.listing_id=sale.listing_id AND link.external_listing_id=sale.external_listing_id
  AND link.external_offer_id IS NOT NULL AND sale.ended_at IS NULL
     LEFT JOIN event_store_events event ON event.stream_id='channels.channel-listing-'||link.channel_listing_id
       AND event.stream_version=link.last_desired_state_sequence
       AND event.event_type='channels.channel-listing.desired-state-changed'
     WHERE sale.connection_id=$1 AND sale.external_listing_id=$2 AND sale.variation=$3"#;

pub const SEEN: &str = "INSERT INTO channels_ebay_listing_looks(connection_id,external_listing_id,variation,end_seen_at)
     VALUES($1,$2,$3,now()) ON CONFLICT(connection_id,external_listing_id,variation) DO UPDATE SET end_seen_at=now()";

pub const ANSWER: &str = "UPDATE channels_ebay_listing_looks SET answer=$5,
       due_at=CASE WHEN $5='restore' THEN now()+make_interval(secs=>$6) ELSE due_at END
     WHERE connection_id=$1 AND external_listing_id=$2 AND variation=$3 AND finding=$4 AND confirmed";

/// `ebayListingLooks.againMs`, in seconds: when what was sent is looked at.
pub const AGAIN: f64 = 900.0;

/// Whether the connection is this seller's eBay, and not ended.
pub async fn is_sellers(db: &Pool, which: Which<'_>) -> Result<bool, Failed> {
    let binds = [
        Bind::Text(which.account),
        Bind::Text(which.id),
        Bind::Whole(ebay::STALE),
    ];
    Ok(!rows::all(db, ebay::COMPARED, &binds).await?.is_empty())
}

pub(super) async fn settle(
    db: &Pool,
    which: Which<'_>,
    choice: Choice,
    keys: &[&str],
) -> Result<Value, Stop> {
    let mut session = db.session().await?;
    let mut settled = 0;
    for key in keys {
        let difference = Difference::of(key).ok_or(Stop::Refused(INVALID))?;
        // One that ended has no values to compare.
        let has_ended = difference.values.expected.bytes().all(|byte| byte == b'0');
        let is_done = match (has_ended, choice) {
            (false, _) => answer(&mut session, which, choice, &difference).await?,
            (true, Choice::Keep) => acknowledge(&mut session, which, &difference, key).await?,
            (true, Choice::Restore) => false,
        };
        settled += usize::from(is_done);
    }
    let mut told = json!({ "settled": settled, "changed": keys.len() - settled });
    if choice == Choice::Restore && settled > 0 {
        told["sending"] = true.into();
    }
    Ok(told)
}

/// The eBay listing a row is about, which is the key of what was seen of it.
struct Listing<'a>([&'a str; 3]);

impl<'a> Listing<'a> {
    fn of(row: &'a Row) -> Result<Self, Failed> {
        let [connection, listing, variation] = ["connectionId", "externalListingId", "variation"];
        Ok(Self([
            text(row, connection)?,
            text(row, listing)?,
            text(row, variation)?,
        ]))
    }

    fn binds(&self) -> [Param<'_>; 3] {
        let Self([connection, listing, variation]) = self;
        [
            (connection, Type::TEXT),
            (listing, Type::TEXT),
            (variation, Type::TEXT),
        ]
    }
}

/// `acknowledgeEnd`: the seller has seen that the listing ended.
async fn acknowledge(
    session: &mut Session,
    which: Which<'_>,
    difference: &Difference<'_>,
    key: &str,
) -> Result<bool, Failed> {
    let only = [difference.listing];
    let ended = ebay::ended(session, which.account, which.id, 1, Some(&only)).await?;
    let Some(row) = ended.first() else {
        return Ok(false);
    };
    if ebay::end_key(row)? != key {
        return Ok(false);
    }
    session.execute(SEEN, &Listing::of(row)?.binds()).await?;
    Ok(true)
}

/// `answer`: whether the answer stands. The same one again does nothing twice.
async fn answer(
    session: &mut Session,
    which: Which<'_>,
    choice: Choice,
    difference: &Difference<'_>,
) -> Result<bool, Stop> {
    let values = &difference.values;
    let binds: [Param<'_>; 5] = [
        (&which.account, Type::TEXT),
        (&which.id, Type::TEXT),
        (&difference.listing, Type::TEXT),
        (&values.observed, Type::TEXT),
        (&values.expected, Type::TEXT),
    ];
    let found = read_on(session, FOUND, &binds).await?;
    let Some(found) = found.first() else {
        return Ok(false);
    };
    let word = match choice {
        Choice::Keep => "keep",
        Choice::Restore => "restore",
    };
    if column(found, "answer")? == word {
        return Ok(true);
    }
    let listing = Listing::of(found)?;
    if choice == Choice::Restore {
        let Some(wanted) = wanted(session, &listing, values.expected).await? else {
            return Ok(false);
        };
        let why = json!([values.observed, text(found, "foundAt")?]);
        let why = format!("ebay-difference-{}", digest(&why));
        if !sending::repair(session, &wanted, &why).await? {
            return Ok(false);
        }
    }
    let mut binds = listing.binds().to_vec();
    binds.extend([
        (&values.observed as _, Type::TEXT),
        (&word as _, Type::TEXT),
        (&AGAIN as _, Type::FLOAT8),
    ]);
    // A look found something else in the meantime.
    Ok(session.execute(ANSWER, &binds).await? == 1)
}

/// What is to be sent to eBay again, where nothing is on its way and it is still what the seller saw.
async fn wanted(
    session: &mut Session,
    listing: &Listing<'_>,
    hash: &str,
) -> Result<Option<Wanted>, Failed> {
    const SAID: Names = Names {
        id: "eventId",
        stream: "streamId",
        version: "streamVersion",
        position: "globalPosition",
        occurred: "occurredAt",
    };
    let listed = read_on(session, LISTED, &listing.binds()).await?;
    let Some(row) = listed.first() else {
        return Ok(None);
    };
    let payload = column(row, "payload")?;
    if payload.is_null()
        || column(row, "eventId")?.is_null()
        || column(row, "busy")? == true
        || payload.get("desiredStateHash").and_then(Value::as_str) != Some(hash)
    {
        return Ok(None);
    }
    let wanted = Wanted::of(row, &SAID, payload)?;
    let is_its_own = wanted.is_of(text(row, "connectionId")?, text(row, "channelListingId")?);
    is_its_own.then_some(Some(wanted)).ok_or_else(rows::unread)
}

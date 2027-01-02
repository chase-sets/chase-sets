//! The statements that keep which eBay listing a card in stock was added from, and whether it may
//! still sell there (`ebay-card-origins/read-model/store.ts`).
use chase_sets_projection_runner::postgres::{Error, Handler};

/// A card's sales at eBay are counted here. A link that only records the orders of an added card
/// counts for nothing.
macro_rules! managed {
    () => {
        "EXISTS (SELECT 1 FROM channels_ebay_sale_links managed
  WHERE managed.account_id=origin.account_id AND managed.inventory_item_id=origin.item_id
    AND managed.variation<>'added')"
    };
}

/// Cards that came into stock before their listing was noted down first.
macro_rules! added {
    ($which:literal) => {
        concat!(
            "INSERT INTO channels_ebay_card_origins(account_id,item_id,binding_id,external_listing_id,added_at,managed_at)
  SELECT stock.account_id,stock.item_id,binding.binding_id,stock.listing_id,stock.updated_at,CASE WHEN ",
            managed!(),
            " THEN now() END
  FROM channels_ebay_listing_stock stock CROSS JOIN LATERAL (SELECT stock.account_id,stock.item_id) origin
  JOIN channels_ebay_seller_bindings binding ON binding.current_connection_id=stock.connection_id
    AND binding.account_id=stock.account_id AND binding.subject_fingerprint IS NOT NULL
  WHERE stock.status='added' AND ",
            $which,
            " ON CONFLICT DO NOTHING"
        )
    };
}

/// An account's.
pub const ADDED: &str = added!("($1::text IS NULL OR stock.account_id=$1)");
/// A Connection's.
pub(crate) const ADDED_THERE: &str = added!("stock.connection_id=$1");
/// The cards whose sales at eBay are counted here for as long as the Connection lasts.
pub(crate) const MANAGED_THERE: &str = concat!(
    "UPDATE channels_ebay_card_origins origin SET managed_at=now() FROM channels_ebay_seller_bindings binding
     WHERE origin.managed_at IS NULL AND binding.binding_id=origin.binding_id AND binding.current_connection_id=$1
       AND ",
    managed!()
);

/// Keeps when the last complete reading of a seller's listings began. No row where one that began later
/// is kept already: this one then says nothing. The next daily look is a day away.
pub const LATEST: &str = "UPDATE channels_ebay_seller_bindings SET cards_read_at=$2,cards_check_due_at=now()+make_interval(secs => $3)
     WHERE binding_id=$1 AND (cards_read_at IS NULL OR cards_read_at<=$2) RETURNING binding_id";

/// A check says nothing of a card that was added, or that the seller looked at, since it began. Nor
/// of one that is found soon after a sale: the search can still show that.
pub const FOUND: &str = concat!(
    "UPDATE channels_ebay_card_origins origin SET
       seen_at=CASE WHEN external_listing_id=ANY($2::text[]) THEN $4 ELSE seen_at END,
       missing_at=CASE WHEN external_listing_id=ANY($2::text[]) THEN CASE WHEN missing_at>$4 THEN missing_at END
         WHEN ",
    managed!(),
    " THEN missing_at ELSE coalesce(missing_at,$4) END,
       managed_at=CASE WHEN ",
    managed!(),
    " THEN coalesce(managed_at,$4) END,
       confirmed_at=CASE WHEN external_listing_id=ANY($2::text[]) THEN NULL ELSE confirmed_at END,
       retry_at=now(),attempts=0
     WHERE binding_id=$1 AND external_listing_id<>ALL($3::text[]) AND added_at<$4
       AND (confirmed_at IS NULL OR confirmed_at<$4)
       AND (external_listing_id<>ALL($2::text[]) OR sold_at IS NULL OR sold_at<$4-make_interval(secs => $5) OR ",
    managed!(),
    ")"
);
/// Notes which listing a card comes from before it is added, so it is never in stock without this.
pub const TO_ADD: &str = "INSERT INTO channels_ebay_card_origins(account_id,item_id,binding_id,external_listing_id,added_at)
     SELECT $1,$3,binding_id,$4,now() FROM channels_ebay_seller_bindings
     WHERE current_connection_id=$2 AND account_id=$1 AND subject_fingerprint IS NOT NULL
     ON CONFLICT (account_id,item_id) DO UPDATE SET item_id=EXCLUDED.item_id RETURNING item_id";

/// Any sale of a listing that a card was added from says that the card sold, unless the listing is
/// managed here, the seller answered or a check saw it for sale since.
pub const SOLD: &str = concat!(
    "UPDATE channels_ebay_card_origins origin SET sold_at=sale.sold_at,
       missing_at=CASE WHEN coalesce(origin.confirmed_at,origin.missing_at)>=sale.sold_at THEN origin.missing_at ELSE greatest(now(),sale.sold_at) END,
       confirmed_at=CASE WHEN origin.confirmed_at>=sale.sold_at THEN origin.confirmed_at END,
       retry_at=now(),attempts=0
     FROM (SELECT listing_id,max(sold_at) AS sold_at FROM unnest($2::text[],$3::timestamptz[]) line(listing_id,sold_at)
       GROUP BY listing_id) sale
     WHERE origin.binding_id=$1 AND origin.external_listing_id=sale.listing_id AND NOT ",
    managed!(),
    "
       AND (origin.sold_at IS NULL OR origin.sold_at<sale.sold_at)
       AND (origin.seen_at IS NULL OR origin.seen_at-make_interval(secs => $4)<sale.sold_at)"
);

/// Nothing stands against selling the card here: it is managed, or the seller said that it is still there.
macro_rules! settled {
    () => {
        concat!("(origin.confirmed_at IS NOT NULL OR ", managed!(), ")")
    };
}

/// It may have sold at eBay without a sale that was counted here, so it may not stay on sale.
macro_rules! gone {
    () => {
        "(origin.missing_at IS NOT NULL OR (origin.managed_at IS NULL AND NOT (origin.external_listing_id IS NOT NULL AND EXISTS (SELECT 1 FROM channels_ebay_seller_bindings binding
  WHERE binding.binding_id=origin.binding_id AND binding.current_connection_id IS NOT NULL))))"
    };
}

/// Takes one card that is for sale here and may not be, or one whose listings may go back. It comes due again,
/// later each time, until `FINISHED` says it is done. Each pause has a name of its own. `held_at` is the epoch once
/// listings may have begun to go back, so the next pause has a new name and waits for nothing. Every fourth try of a
/// pause that did not finish takes a further name: see the README of `card-origins-runner`.
pub const HOLD: &str = concat!(
    "WITH next AS (SELECT origin.account_id,origin.item_id,",
    settled!(),
    " AS settled FROM channels_ebay_card_origins origin
       WHERE origin.retry_at<=now() AND (missing_at IS NOT NULL OR (managed_at IS NULL AND confirmed_at IS NULL) OR hold_ids<>'{}')
         AND CASE WHEN ",
    settled!(),
    " THEN origin.hold_ids<>'{}' ELSE ",
    gone!(),
    " AND EXISTS (SELECT 1 FROM channels_listing_publication_facts listing
  WHERE listing.inventory_item_id=origin.item_id AND listing.account_id=origin.account_id
    AND listing.listing_status='active')
           AND (origin.held_at IS NULL OR origin.held_at<now()-make_interval(secs => $2)) END
       ORDER BY origin.retry_at,origin.item_id LIMIT 1 FOR UPDATE SKIP LOCKED)
     UPDATE channels_ebay_card_origins origin SET attempts=origin.attempts+1,
       hold_ids=CASE WHEN next.settled OR (origin.held_at IS NULL AND origin.hold_ids<>'{}'
         AND origin.attempts%4<>3) THEN origin.hold_ids
         ELSE origin.hold_ids||gen_random_uuid() END,
       held_at=CASE WHEN next.settled THEN 'epoch'::timestamptz END,
       retry_at=now()+make_interval(secs => least(60*power(2,least(origin.attempts,10)),$1))
     FROM next WHERE origin.account_id=next.account_id AND origin.item_id=next.item_id
     RETURNING origin.account_id AS \"accountId\",origin.item_id AS \"itemId\",origin.binding_id AS \"bindingId\",
       origin.hold_ids::text[] AS \"holdIds\",next.settled,
       ARRAY(SELECT listing.listing_id FROM channels_listing_publication_facts listing
         WHERE listing.inventory_item_id=origin.item_id AND listing.account_id=origin.account_id
         ORDER BY listing.listing_id) AS \"listingIds\""
);
/// The longest wait between two tries (`slowestSeconds`).
pub const SLOWEST: f64 = 3600.0;
/// How long Channels' facts may take to show a pause (`settleSeconds`).
pub const SHOWN: f64 = 300.0;
pub const FINISHED: &str =
    "UPDATE channels_ebay_card_origins SET held_at=CASE WHEN $4 THEN NULL ELSE now() END,
       hold_ids=CASE WHEN $4 THEN '{}' ELSE hold_ids END,retry_at=now(),attempts=0
     WHERE account_id=$1 AND item_id=$2 AND hold_ids=$3::text[]::uuid[]";

/// Takes the connected seller who waits longest for the daily look: one with a card in stock whose eBay listing is
/// not managed and of which nothing is known to have changed.
pub const LOOK: &str = concat!(
    "UPDATE channels_ebay_seller_bindings SET cards_check_due_at=now()+make_interval(secs => $2)
     WHERE binding_id=(SELECT binding.binding_id FROM channels_ebay_seller_bindings binding
       WHERE binding.environment=$1 AND binding.current_connection_id IS NOT NULL
         AND binding.capabilities ? 'listingCensus'
         AND (binding.cards_check_due_at IS NULL OR binding.cards_check_due_at<=now())
         AND EXISTS (SELECT 1 FROM channels_ebay_card_origins origin
           JOIN channels_inventory_item_facts item ON item.item_id=origin.item_id AND item.account_id=origin.account_id
             AND item.total_quantity>0
           WHERE origin.binding_id=binding.binding_id AND origin.external_listing_id IS NOT NULL
             AND origin.missing_at IS NULL AND origin.confirmed_at IS NULL
             AND origin.added_at<now()-make_interval(secs => $3) AND NOT ",
    managed!(),
    ")
       ORDER BY binding.cards_check_due_at NULLS FIRST,binding.binding_id LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING account_id AS \"accountId\",current_connection_id AS \"connectionId\",now() AS \"startedAt\""
);
/// How long a look that did not finish waits for the next try, in seconds (`lookAgainSeconds`).
pub const LOOK_AGAIN: f64 = 10_800.0;
/// Whether the scan that names the listings eBay was asked to move is from the last day (`scannedToday`).
pub const SCANNED: &str = "SELECT 1 FROM event_store_events WHERE stream_id=$1 AND stream_version=$2 AND recorded_at>now()-make_interval(secs => $3)";

/// Has orders read for each seller with a card that was added from an eBay listing (`startAddedCardSales`).
pub const SALES: &str = "INSERT INTO channels_ebay_order_reads(connection_id,account_id)
     SELECT binding.current_connection_id,binding.account_id FROM channels_ebay_seller_bindings binding
     WHERE binding.capabilities ? 'orders'
       AND EXISTS (SELECT 1 FROM channels_ebay_listing_stock stock WHERE stock.connection_id=binding.current_connection_id
         AND stock.account_id=binding.account_id AND stock.status='added')
       AND NOT EXISTS (SELECT 1 FROM channels_ebay_order_reads reads WHERE reads.connection_id=binding.current_connection_id)
     FOR SHARE OF binding SKIP LOCKED ON CONFLICT DO NOTHING";

/// The cards of closed accounts.
pub const CLOSED: &str = "DELETE FROM channels_ebay_card_origins origin WHERE EXISTS (SELECT 1 FROM channels_ebay_closed_accounts closed
     WHERE closed.account_id=origin.account_id)";
/// Which listing at eBay a card had, once the seller's account there is forgotten.
pub const UNNAMED: &str = "UPDATE channels_ebay_card_origins origin SET external_listing_id=NULL
     WHERE origin.external_listing_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM channels_ebay_seller_bindings binding
       WHERE binding.binding_id=origin.binding_id AND binding.subject_fingerprint IS NOT NULL)";

/// How many seconds the search may still show a listing that sold (`searchLagSeconds`).
pub const LAG: f64 = 3600.0;
/// `daySeconds`
pub const DAY: f64 = 86_400.0;

/// Keeps what a disconnect is about to forget: which cards came from that account at eBay, and
/// which of them were managed (`rememberCardsOfConnection`).
pub(crate) async fn keep(handler: &Handler<'_>, connection: &str) -> Result<(), Error> {
    handler.run(ADDED_THERE, &[&connection]).await?;
    handler.run(MANAGED_THERE, &[&connection]).await?;
    Ok(())
}

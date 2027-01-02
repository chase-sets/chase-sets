//! What is kept of the photos a seller asked for (`read-model/store.ts`). The statements are the
//! incumbent's, with a lease made in the statement and every value given a type.
use crate::listed::{Brought, CARDS, Missed};
use chase_sets_channels_ebay_listing_label_runner::postgres::reading::Halt;
use chase_sets_projection_runner::postgres::{Audit, Error, Handler, append::Context};
use serde::Serialize;
use serde_json::Value;
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};

/// How long the cards of a claim are held, and again before each photo.
pub(crate) const LEASE_SECONDS: f64 = 180.0;

macro_rules! due {
    () => {
        "channels_ebay_listing_photos photos
     LEFT JOIN channels_ebay_listing_stock stock ON stock.connection_id=photos.connection_id
       AND stock.listing_id=photos.listing_id AND stock.account_id=photos.account_id AND stock.status='added'"
    };
}

/// The listing here of an added card (`stockDraftSql`): the only open one of its inventory item,
/// whoever made it, or else the draft the card was given.
macro_rules! stock_draft {
    () => {
        "CASE WHEN stock.status='added' THEN coalesce((SELECT max(here.listing_id)
  FROM channels_listing_publication_facts here WHERE here.inventory_item_id=stock.item_id
    AND here.account_id=stock.account_id AND here.listing_status<>'withdrawn' HAVING count(*)=1),stock.draft_id) END"
    };
}
pub(crate) use stock_draft;

/// All cards of a claim have one lease, so it is made once, by a query of its own. A draft that
/// was found by its slab is kept with the card. Any other card has the draft the list gave it.
pub(crate) const CLAIM: &str = concat!(
    "WITH seller AS (SELECT photos.connection_id FROM ",
    due!(),
    "
       JOIN channels_connection_facts connection ON connection.connection_id=photos.connection_id
         AND connection.environment=$1 AND connection.status='active'
       WHERE photos.due_at<=now() AND coalesce(stock.draft_id,photos.draft_id) IS NOT NULL ORDER BY photos.due_at,photos.connection_id LIMIT 1),
     next AS (SELECT photos.connection_id,photos.listing_id,coalesce(photos.draft_id,",
    stock_draft!(),
    ") AS draft_id,
         photos.draft_id IS NOT NULL AS matched FROM ",
    due!(),
    "
       JOIN seller ON seller.connection_id=photos.connection_id
       WHERE photos.due_at<=now() AND coalesce(stock.draft_id,photos.draft_id) IS NOT NULL ORDER BY photos.due_at,photos.listing_id LIMIT $3 FOR UPDATE OF photos SKIP LOCKED)
     UPDATE channels_ebay_listing_photos photos
       SET lease_id=(SELECT gen_random_uuid()),attempts=photos.attempts+1,due_at=now()+make_interval(secs=>$2)
     FROM next WHERE photos.connection_id=next.connection_id AND photos.listing_id=next.listing_id
     RETURNING photos.connection_id AS \"connectionId\",photos.account_id AS \"accountId\",photos.listing_id AS \"listingId\",
       next.draft_id AS \"draftId\",next.matched,photos.authority,photos.brought,photos.attempts,photos.lease_id::text AS lease"
);

pub(crate) const KEEP: &str =
    "UPDATE channels_ebay_listing_photos SET due_at=clock_timestamp()+make_interval(secs=>$3)
     WHERE connection_id=$1 AND lease_id=$2::text::uuid AND due_at>clock_timestamp() RETURNING listing_id";

/// A change of a card, for as long as it is held.
macro_rules! change {
    ($assignments:literal) => {
        concat!(
            "UPDATE channels_ebay_listing_photos SET ",
            $assignments,
            "
     WHERE connection_id=$1 AND listing_id=$2 AND lease_id=$3::text::uuid AND due_at>clock_timestamp() RETURNING listing_id"
        )
    };
}

pub(crate) const SAVE: &str = change!("brought=$4::text::jsonb");
pub(crate) const FINISH: &str =
    change!("status='done',due_at=NULL,lease_id=NULL,missed=$4::text::jsonb,left_out=$5");
pub(crate) const FAIL: &str = change!("status='failed',due_at=NULL,lease_id=NULL,reason=$4");
pub(crate) const POSTPONE: &str = change!("lease_id=NULL,due_at=now()+make_interval(secs=>$4)");

pub(crate) const FORGET: &str =
    "DELETE FROM channels_ebay_listing_photos photos WHERE photos.asked_at<now()-interval '90 days'
     OR NOT EXISTS (SELECT 1 FROM channels_ebay_seller_bindings binding
       WHERE binding.current_connection_id=photos.connection_id)
     OR (photos.draft_id IS NULL AND NOT EXISTS (SELECT 1 FROM channels_ebay_listing_stock stock
       WHERE stock.connection_id=photos.connection_id AND stock.listing_id=photos.listing_id))";

fn get<'a, T: FromSql<'a>>(row: &'a Row, name: &str) -> Result<T, Error> {
    row.try_get(name).map_err(|_| Error::State)
}

/// A card whose photos this process brings in (`PhotoClaim`). Every write asks that it still
/// holds it.
#[derive(Debug, Clone)]
pub(crate) struct Claim {
    pub connection: String,
    pub account: String,
    pub listing: String,
    pub draft: String,
    /// The draft was found by the slab, so that must still hold when photos come in.
    pub matched: bool,
    authority: Value,
    brought: Value,
    pub attempts: i32,
    lease: String,
}

impl Claim {
    /// Takes the cards of the seller who waits longest, as many as one read of eBay answers for.
    pub async fn take(handler: &Handler<'_>, environment: &str) -> Result<Vec<Self>, Error> {
        let most = CARDS as i64;
        let rows = handler
            .rows(CLAIM, &[&environment, &LEASE_SECONDS, &most])
            .await?;
        let taken = rows.iter().map(|row| {
            Ok(Self {
                connection: get(row, "connectionId")?,
                account: get(row, "accountId")?,
                listing: get(row, "listingId")?,
                draft: get(row, "draftId")?,
                matched: get(row, "matched")?,
                authority: get(row, "authority")?,
                brought: get(row, "brought")?,
                attempts: get(row, "attempts")?,
                lease: get(row, "lease")?,
            })
        });
        taken.collect()
    }

    /// Whose card it is.
    pub fn seller(&self) -> (&str, &str) {
        (&self.account, &self.connection)
    }

    /// What was brought in before.
    pub fn brought(&self) -> Result<Vec<Brought>, Error> {
        serde_json::from_value(self.brought.clone()).map_err(|_| Error::State)
    }

    /// In whose name photos are recorded: that of who asked for them.
    pub fn context(&self) -> Result<Context, Error> {
        let text = |name: &str| self.authority[name].as_str().map(str::to_owned);
        Ok(Context {
            audit: Audit {
                tenant_id: text("tenantId").ok_or(Error::State)?,
                performed_by_user_id: text("userId").ok_or(Error::State)?,
                for_account_id: self.account.clone(),
            },
            trace_id: None,
            span_id: None,
            parent_span_id: None,
            trace_state: None,
        })
    }

    /// Keeps every card of the claim that is not finished, so that one with many photos does not
    /// cost the next ones their turn.
    pub async fn keep(&self, handler: &Handler<'_>) -> Result<(), Halt> {
        let held = handler
            .rows(KEEP, &[&self.connection, &self.lease, &LEASE_SECONDS])
            .await?;
        for row in &held {
            if get::<&str>(row, "listing_id")? == self.listing {
                return Ok(());
            }
        }
        Err(Halt::Lost)
    }

    /// One change of the card, or why nothing more may happen in its name.
    async fn change(
        &self,
        handler: &Handler<'_>,
        sql: &'static str,
        values: &[&(dyn ToSql + Sync)],
    ) -> Result<(), Halt> {
        let held: [&(dyn ToSql + Sync); 3] = [&self.connection, &self.listing, &self.lease];
        let changed = handler.rows(sql, &[&held, values].concat()).await?;
        changed.first().map(drop).ok_or(Halt::Lost)
    }

    pub async fn save(&self, handler: &Handler<'_>, brought: &[Brought]) -> Result<(), Halt> {
        self.change(handler, SAVE, &[&text(brought)?]).await
    }

    pub async fn finish(
        &self,
        handler: &Handler<'_>,
        missed: &[Missed],
        left_out: i32,
    ) -> Result<(), Halt> {
        self.change(handler, FINISH, &[&text(missed)?, &left_out])
            .await
    }

    pub async fn fail(&self, handler: &Handler<'_>, reason: &str) -> Result<(), Halt> {
        self.change(handler, FAIL, &[&reason]).await
    }

    /// Gives the card back for a later try.
    pub async fn postpone(&self, handler: &Handler<'_>, seconds: f64) -> Result<(), Halt> {
        self.change(handler, POSTPONE, &[&seconds]).await
    }
}

fn text<T: Serialize>(of: &[T]) -> Result<String, Error> {
    serde_json::to_string(of).map_err(|_| Error::State)
}

/// Removes what belongs to a connection that has ended or a card nobody kept, and old results.
pub(crate) async fn forget(handler: &Handler<'_>) -> Result<(), Error> {
    handler.run(FORGET, &[]).await.map(drop)
}

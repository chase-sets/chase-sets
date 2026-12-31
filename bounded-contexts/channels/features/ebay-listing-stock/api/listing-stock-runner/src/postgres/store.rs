//! What is kept of a seller's list (`read-model/store.ts`). The statements are the
//! incumbent's, with a lease made in the statement and every value given a type.
use crate::stock::List;
use chase_sets_channels_ebay_listing_label_runner::postgres::reading::Halt;
use chase_sets_projection_runner::postgres::{Error, Handler};
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};

/// How long a run is held, and again with every page read.
pub(crate) const LEASE_SECONDS: f64 = 180.0;

pub(crate) const CLAIM: &str = "WITH next AS (SELECT run.connection_id FROM channels_ebay_stock_runs run
       JOIN channels_connection_facts connection ON connection.connection_id=run.connection_id
         AND connection.environment=$1 AND connection.status='active'
       WHERE run.due_at<=now() ORDER BY run.due_at,run.connection_id LIMIT 1 FOR UPDATE OF run SKIP LOCKED)
     UPDATE channels_ebay_stock_runs run SET lease_id=gen_random_uuid(),attempts=run.attempts+1,due_at=now()+make_interval(secs=>$2)
     FROM next WHERE run.connection_id=next.connection_id
     RETURNING run.connection_id AS \"connectionId\",run.account_id AS \"accountId\",run.lease_id::text AS lease,run.attempts,
       run.checkpoint,run.census_reservation::text AS reservation,extract(epoch FROM now()-run.asked_at)::float8 AS \"askedFor\"";

/// A change of a run, for as long as it is held.
macro_rules! change {
    ($assignments:literal) => {
        concat!(
            "UPDATE channels_ebay_stock_runs SET ",
            $assignments,
            "
     WHERE connection_id=$1 AND lease_id=$2::text::uuid AND due_at>clock_timestamp() RETURNING connection_id"
        )
    };
}

pub(crate) const START_READING: &str =
    change!("census_reservation=$3::text::uuid,checkpoint=NULL,read_at=clock_timestamp()");
pub(crate) const SAVE: &str =
    change!("checkpoint=$3,attempts=1,due_at=clock_timestamp()+make_interval(secs=>$4)");
pub(crate) const FINISH: &str = change!(
    "stage='ready',list=$3::text::jsonb,due_at=NULL,lease_id=NULL,checkpoint=NULL,census_reservation=NULL"
);
pub(crate) const FAIL: &str = change!(
    "stage='failed',reason=$3,due_at=NULL,lease_id=NULL,checkpoint=NULL,census_reservation=NULL"
);
pub(crate) const POSTPONE: &str = change!("lease_id=NULL,due_at=now()+make_interval(secs=>$3)");

pub(crate) const FORGET_RUNS: &str = "DELETE FROM channels_ebay_stock_runs run WHERE NOT EXISTS (SELECT 1 FROM channels_ebay_seller_bindings binding
     WHERE binding.current_connection_id=run.connection_id)";
pub(crate) const FORGET_STOCK: &str =
    "DELETE FROM channels_ebay_listing_stock stock WHERE stock.asked_at<now()-interval '90 days'
     OR NOT EXISTS (SELECT 1 FROM channels_ebay_seller_bindings binding
       WHERE binding.current_connection_id=stock.connection_id)";

fn get<'a, T: FromSql<'a>>(row: &'a Row, name: &str) -> Result<T, Error> {
    row.try_get(name).map_err(|_| Error::State)
}

/// A run this pass took up (`StockRunClaim`). Every write asks that it still holds it.
pub(crate) struct Claim {
    pub connection: String,
    pub account: String,
    lease: String,
    pub attempts: i32,
    pub checkpoint: Option<String>,
    /// The calls it may spend on reading the seller's listings.
    pub reservation: Option<String>,
    /// Seconds since the seller asked.
    pub asked: f64,
}

impl Claim {
    /// Takes the list that waits longest. A worker that dies gives it back when the lease ends.
    pub async fn take(handler: &Handler<'_>, environment: &str) -> Result<Option<Self>, Error> {
        let rows = handler.rows(CLAIM, &[&environment, &LEASE_SECONDS]).await?;
        let taken = rows.first().map(|row| {
            Ok(Self {
                connection: get(row, "connectionId")?,
                account: get(row, "accountId")?,
                lease: get(row, "lease")?,
                attempts: get(row, "attempts")?,
                checkpoint: get(row, "checkpoint")?,
                reservation: get(row, "reservation")?,
                asked: get(row, "askedFor")?,
            })
        });
        taken.transpose()
    }

    /// Whose run it is.
    pub fn seller(&self) -> (&str, &str) {
        (&self.account, &self.connection)
    }

    /// One change of the run, or why nothing more may happen in its name.
    async fn change(
        &self,
        handler: &Handler<'_>,
        sql: &'static str,
        values: &[&(dyn ToSql + Sync)],
    ) -> Result<(), Halt> {
        let held: [&(dyn ToSql + Sync); 2] = [&self.connection, &self.lease];
        let changed = handler.rows(sql, &[&held, values].concat()).await?;
        changed.first().map(drop).ok_or(Halt::Lost)
    }

    /// Starts reading eBay from the beginning.
    pub async fn start_reading(
        &self,
        handler: &Handler<'_>,
        reservation: &str,
    ) -> Result<(), Halt> {
        self.change(handler, START_READING, &[&reservation]).await
    }

    /// Keeps what was read so far, and the lease while reading goes on.
    pub async fn save(&self, handler: &Handler<'_>, checkpoint: &str) -> Result<(), Halt> {
        self.change(handler, SAVE, &[&checkpoint, &LEASE_SECONDS])
            .await
    }

    /// Shows the seller what they can choose from.
    pub async fn finish(&self, handler: &Handler<'_>, list: &List) -> Result<(), Halt> {
        let list = serde_json::to_string(list).map_err(|_| Error::State)?;
        self.change(handler, FINISH, &[&list]).await
    }

    pub async fn fail(&self, handler: &Handler<'_>, reason: &str) -> Result<(), Halt> {
        self.change(handler, FAIL, &[&reason]).await
    }

    /// Gives the run back for a later try.
    pub async fn postpone(&self, handler: &Handler<'_>, seconds: f64) -> Result<(), Halt> {
        self.change(handler, POSTPONE, &[&seconds]).await
    }
}

/// Removes what belongs to a connection that has ended, and old results.
pub(crate) async fn forget(handler: &Handler<'_>) -> Result<(), Error> {
    for sql in [FORGET_RUNS, FORGET_STOCK] {
        handler.run(sql, &[]).await?;
    }
    Ok(())
}

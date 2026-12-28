//! What is kept of a seller's labels (`read-model/store.ts`). The statements are the
//! incumbent's, with a lease made in the statement and every value given a type.
use super::Halt;
use crate::labels::{Choice, FAILED_LOOK, List, Open, READ_BACK};
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};

/// How long a run is held, and again with every page read.
pub(crate) const LEASE_SECONDS: f64 = 180.0;
/// A confirmation that could not be sent for this long is dropped rather than sent out of
/// the blue.
pub(crate) const CONFIRMED_SECONDS: f64 = 3600.0;

pub(crate) const CLAIM: &str = "WITH next AS (SELECT run.connection_id FROM channels_ebay_label_runs run
       JOIN channels_connection_facts connection ON connection.connection_id=run.connection_id
         AND connection.environment=$1 AND connection.status='active'
       WHERE run.due_at<=now() AND run.stage=ANY($2::text[])
       ORDER BY run.due_at,run.connection_id LIMIT 1 FOR UPDATE OF run SKIP LOCKED)
     UPDATE channels_ebay_label_runs run SET lease_id=gen_random_uuid(),attempts=run.attempts+1,due_at=now()+make_interval(secs=>$3)
     FROM next WHERE run.connection_id=next.connection_id
     RETURNING run.connection_id AS \"connectionId\",run.account_id AS \"accountId\",run.lease_id::text AS lease,run.stage,
       run.attempts,run.checkpoint,run.census_reservation::text AS reservation,run.task_id AS \"taskId\",
       coalesce((SELECT jsonb_agg(choice ORDER BY position) FROM jsonb_array_elements(run.list->'choices')
         WITH ORDINALITY AS listed(choice,position) WHERE run.chosen ? (choice->>'key')),'[]'::jsonb) AS choices,
       extract(epoch FROM now()-run.asked_at)::float8 AS \"askedFor\",
       extract(epoch FROM now()-run.confirmed_at)::float8 AS \"confirmedFor\",
       extract(epoch FROM now()-run.checked_at)::float8 AS \"checkedFor\",
       extract(epoch FROM now()-run.task_created_at)::float8 AS \"taskFor\",
       extract(epoch FROM now()-run.upload_at)::float8 AS \"uploadedFor\"";

/// A change of a run, for as long as it is held.
macro_rules! change {
    ($assignments:literal) => {
        concat!(
            "UPDATE channels_ebay_label_runs SET ",
            $assignments,
            "
     WHERE connection_id=$1 AND lease_id=$2::text::uuid AND due_at>clock_timestamp() RETURNING connection_id"
        )
    };
}

pub(crate) const START_READING: &str =
    change!("census_reservation=$3::text::uuid,checkpoint=NULL,checked_at=NULL");
pub(crate) const SAVE: &str = change!(
    "checkpoint=$3,attempts=CASE WHEN $4 THEN 1 ELSE attempts END,due_at=clock_timestamp()+make_interval(secs=>$5)"
);
pub(crate) const END_CHECK: &str =
    change!("chosen=$3::text::jsonb,census_reservation=NULL,checked_at=coalesce(checked_at,now())");
pub(crate) const FINISH_LIST: &str = change!(
    "stage='ready',list=$3::text::jsonb,read_at=now(),due_at=NULL,lease_id=NULL,checkpoint=NULL,census_reservation=NULL"
);
pub(crate) const FAIL: &str = change!(
    "stage='failed',reason=$3,due_at=NULL,lease_id=NULL,checkpoint=NULL,census_reservation=NULL"
);
pub(crate) const POSTPONE: &str = change!(
    "lease_id=NULL,due_at=now()+make_interval(secs=>$3),attempts=attempts-CASE WHEN $4 THEN 1 ELSE 0 END"
);
pub(crate) const SAVE_TASK: &str = change!("task_id=$3,task_created_at=now()");
pub(crate) const START_UPLOAD: &str = change!(
    "stage='sent',upload_at=clock_timestamp(),attempts=0,checkpoint=NULL,checked_at=NULL,due_at=clock_timestamp()+make_interval(secs=>$3)"
);
pub(crate) const FINISH: &str =
    change!("stage='done',due_at=NULL,lease_id=NULL,checkpoint=NULL,census_reservation=NULL");

pub(crate) const LATE: &str = "SELECT confirmed_at<clock_timestamp()-make_interval(secs=>$3) AS late FROM channels_ebay_label_runs
     WHERE connection_id=$1 AND lease_id=$2::text::uuid FOR UPDATE";
pub(crate) const WRITE: &str = "INSERT INTO channels_ebay_listing_labels AS known(connection_id,listing_id,account_id,title,item_id,label,status)
     SELECT $1,choice.\"listingId\",$2,choice.title,choice.\"itemId\",choice.label,$4
       FROM jsonb_to_recordset($3::text::jsonb) AS choice(\"listingId\" text,title text,\"itemId\" text,label text)
     ON CONFLICT(connection_id,listing_id) DO UPDATE SET account_id=$2,title=EXCLUDED.title,item_id=EXCLUDED.item_id,
       label=EXCLUDED.label,status=EXCLUDED.status,message=NULL,looks=0,failed_looks=0,look_at=NULL,asked_at=now(),
       updated_at=now()
     WHERE known.status NOT IN ('sending','accepted','unknown')";
pub(crate) const ANSWER: &str = "UPDATE channels_ebay_listing_labels sent SET status=result.status,message=result.message,updated_at=now(),
       look_at=CASE WHEN result.status IN ('accepted','unknown') THEN now()+make_interval(secs=>$4) END
     FROM (SELECT label.listing_id,coalesce(answer.status,$3) AS status,answer.message
       FROM channels_ebay_listing_labels label
       LEFT JOIN jsonb_to_recordset($2::text::jsonb) AS answer(\"listingId\" text,status text,message text)
         ON answer.\"listingId\"=label.listing_id
       WHERE label.connection_id=$1 AND label.status='sending') AS result
     WHERE sent.connection_id=$1 AND sent.listing_id=result.listing_id AND sent.status='sending'";
pub(crate) const OPEN: &str =
    "SELECT listing_id AS \"listingId\",label,looks FROM channels_ebay_listing_labels
     WHERE connection_id=$1 AND status IN ('accepted','unknown') ORDER BY listing_id";
pub(crate) const CLAIM_LOOK: &str = "WITH next AS (SELECT label.connection_id FROM channels_ebay_listing_labels label
       JOIN channels_connection_facts connection ON connection.connection_id=label.connection_id
         AND connection.environment=$1 AND connection.status='active'
       WHERE label.look_at<=now() ORDER BY label.look_at,label.connection_id LIMIT 1),
     taken AS (UPDATE channels_ebay_listing_labels label SET failed_looks=label.failed_looks+1,
         look_at=now()+make_interval(
           secs=>($2::integer[])[least(label.failed_looks+1,cardinality($2::integer[]))])
       FROM next WHERE label.connection_id=next.connection_id AND label.look_at<=now()
       RETURNING label.connection_id,label.account_id,label.listing_id)
     SELECT connection_id AS \"connectionId\",account_id AS \"accountId\",array_agg(listing_id) AS \"listingIds\"
     FROM taken GROUP BY connection_id,account_id";
pub(crate) const DELAY_LOOKS: &str = "UPDATE channels_ebay_listing_labels label SET look_at=greatest(label.look_at,failed.look_at),
       failed_looks=greatest(label.failed_looks,failed.looks)
     FROM (SELECT max(look_at) AS look_at,max(failed_looks) AS looks FROM channels_ebay_listing_labels
       WHERE connection_id=$1 AND listing_id=ANY($2::text[]) AND look_at IS NOT NULL) AS failed
     WHERE label.connection_id=$1 AND label.look_at IS NOT NULL AND failed.look_at IS NOT NULL";
pub(crate) const COUNT_LOOK: &str =
    "UPDATE channels_ebay_listing_labels SET looks=looks+1,failed_looks=0,
       look_at=now()+make_interval(secs=>($3::integer[])[least(looks+2,cardinality($3::integer[]))])
     WHERE connection_id=$1 AND listing_id=ANY($2::text[]) AND status IN ('accepted','unknown')";
pub(crate) const SETTLE: &str = "UPDATE channels_ebay_listing_labels label SET status=result.status,look_at=NULL,updated_at=now()
     FROM jsonb_to_recordset($2::text::jsonb) AS result(\"listingId\" text,status text)
     WHERE label.connection_id=$1 AND label.listing_id=result.\"listingId\" AND label.status IN ('accepted','unknown')";
pub(crate) const FORGET_RUNS: &str = "DELETE FROM channels_ebay_label_runs run WHERE NOT EXISTS (SELECT 1 FROM channels_ebay_seller_bindings binding
     WHERE binding.current_connection_id=run.connection_id)";
pub(crate) const FORGET_LABELS: &str =
    "DELETE FROM channels_ebay_listing_labels label WHERE label.asked_at<now()-interval '90 days'
     OR NOT EXISTS (SELECT 1 FROM channels_ebay_seller_bindings binding
       WHERE binding.current_connection_id=label.connection_id)";
pub(crate) const SKUS: &str = "SELECT skus FROM channels_ebay_listing_checks WHERE binding_id=$1";

fn get<'a, T: FromSql<'a>>(row: &'a Row, name: &str) -> Result<T, Error> {
    row.try_get(name).map_err(|_| Error::State)
}

fn written(value: &impl Serialize) -> Result<String, Error> {
    serde_json::to_string(value).map_err(|_| Error::State)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Stage {
    Reading,
    Confirmed,
    Sent,
}

/// The stages that are worked on. Off, only what eBay may already have.
pub(crate) fn stages(enabled: bool) -> &'static [&'static str] {
    if enabled {
        &["reading", "confirmed", "sent"]
    } else {
        &["sent"]
    }
}

/// A run this pass took up (`LabelRunClaim`). Every write asks that it still holds it.
pub(crate) struct Claim {
    pub connection: String,
    pub account: String,
    lease: String,
    pub stage: Stage,
    pub attempts: i32,
    pub checkpoint: Option<String>,
    /// The calls it may spend on reading the seller's listings.
    pub reservation: Option<String>,
    /// The confirmed listings as they are stored; empty while a list is being read. They are
    /// parsed once the claim stands, so that damaged ones stop only their own run.
    choices: Value,
    pub task: Option<String>,
    /// Seconds since the seller asked for the list, confirmed it, their listings were read
    /// again in full, the task was made and the upload started.
    pub asked: f64,
    pub confirmed: Option<f64>,
    pub checked: Option<f64>,
    pub tasked: Option<f64>,
    pub uploaded: Option<f64>,
}

/// What became of a label eBay answered for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Outcome {
    pub listing_id: String,
    pub status: &'static str,
    pub message: Option<String>,
}

impl Claim {
    /// Takes the run that waits longest. A worker that dies gives it back when the lease ends.
    pub async fn take(
        handler: &Handler<'_>,
        environment: &str,
        enabled: bool,
    ) -> Result<Option<Self>, Error> {
        let stages = stages(enabled);
        let rows = handler
            .rows(CLAIM, &[&environment, &stages, &LEASE_SECONDS])
            .await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        Ok(Some(Self {
            connection: get(row, "connectionId")?,
            account: get(row, "accountId")?,
            lease: get(row, "lease")?,
            stage: match get(row, "stage")? {
                "reading" => Stage::Reading,
                "confirmed" => Stage::Confirmed,
                "sent" => Stage::Sent,
                _ => return Err(Error::State),
            },
            attempts: get(row, "attempts")?,
            checkpoint: get(row, "checkpoint")?,
            reservation: get(row, "reservation")?,
            choices: get(row, "choices")?,
            task: get(row, "taskId")?,
            asked: get(row, "askedFor")?,
            confirmed: get(row, "confirmedFor")?,
            checked: get(row, "checkedFor")?,
            tasked: get(row, "taskFor")?,
            uploaded: get(row, "uploadedFor")?,
        }))
    }

    /// Whose run it is.
    pub fn seller(&self) -> (&str, &str) {
        (&self.account, &self.connection)
    }

    /// The listings the seller confirmed.
    pub fn choices(&self) -> Result<Vec<Choice>, Error> {
        Vec::deserialize(&self.choices).map_err(|_| Error::State)
    }

    /// The ids of the listings whose labels were sent, which is all that is needed to go by
    /// eBay's answers.
    pub fn listings(&self) -> Vec<&str> {
        listings(&self.choices)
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

    /// Keeps what was read so far, and the lease while reading goes on. Getting further
    /// starts the count of tries again.
    pub async fn save(
        &self,
        handler: &Handler<'_>,
        checkpoint: &str,
        further: bool,
    ) -> Result<(), Halt> {
        self.change(handler, SAVE, &[&checkpoint, &further, &LEASE_SECONDS])
            .await
    }

    /// Leaves only these listings to send, and keeps what was read for a next try that comes
    /// soon.
    pub async fn end_check(&self, handler: &Handler<'_>, choices: &[Choice]) -> Result<(), Halt> {
        let keys: Vec<&str> = choices.iter().map(|choice| choice.key.as_str()).collect();
        self.change(handler, END_CHECK, &[&written(&keys)?]).await
    }

    /// Shows the seller what they can choose from.
    pub async fn finish_list(&self, handler: &Handler<'_>, list: &List) -> Result<(), Halt> {
        self.change(handler, FINISH_LIST, &[&written(list)?]).await
    }

    pub async fn fail(&self, handler: &Handler<'_>, reason: &str) -> Result<(), Halt> {
        self.change(handler, FAIL, &[&reason]).await
    }

    /// Gives the run back for a later try, without counting this one when it never started.
    pub async fn postpone(
        &self,
        handler: &Handler<'_>,
        seconds: f64,
        uncounted: bool,
    ) -> Result<(), Halt> {
        self.change(handler, POSTPONE, &[&seconds, &uncounted])
            .await
    }

    pub async fn save_task(&self, handler: &Handler<'_>, task: &str) -> Result<(), Halt> {
        self.change(handler, SAVE_TASK, &[&task]).await
    }

    /// Has it committed that these labels may now be on their way, before eBay is asked.
    /// From here on the same file is never uploaded again, whatever becomes of the answer.
    /// False, with nothing changed, when the seller confirmed too long ago.
    pub async fn start_upload(
        &self,
        handler: &Handler<'_>,
        choices: &[Choice],
    ) -> Result<bool, Halt> {
        let (connection, lease) = (&self.connection, &self.lease);
        let late = handler
            .rows(LATE, &[connection, lease, &CONFIRMED_SECONDS])
            .await?;
        let late = late.first().map(|row| get::<Option<bool>>(row, "late"));
        if late.transpose()?.flatten() == Some(true) {
            return Ok(false);
        }
        self.change(handler, START_UPLOAD, &[&LEASE_SECONDS])
            .await?;
        self.write(handler, choices, "sending").await?;
        Ok(true)
    }

    /// Records confirmed listings and whether their labels are on their way.
    pub async fn write(
        &self,
        handler: &Handler<'_>,
        choices: &[Choice],
        status: &str,
    ) -> Result<(), Halt> {
        let choices = written(&choices)?;
        let (connection, account) = (&self.connection, &self.account);
        handler
            .run(WRITE, &[connection, account, &choices, &status])
            .await?;
        Ok(())
    }

    /// Ends the run. A label on its way gets eBay's answer, or `otherwise` for all eBay has
    /// no answer for.
    pub async fn finish(
        &self,
        handler: &Handler<'_>,
        answers: &[Outcome],
        otherwise: &str,
    ) -> Result<(), Halt> {
        self.change(handler, FINISH, &[]).await?;
        let (answers, first) = (written(&answers)?, f64::from(READ_BACK[0]));
        handler
            .run(ANSWER, &[&self.connection, &answers, &otherwise, &first])
            .await?;
        Ok(())
    }
}

/// The listing each stored choice names, or an empty text where one names none.
pub(crate) fn listings(choices: &Value) -> Vec<&str> {
    let choices = choices.as_array().into_iter().flatten();
    choices
        .map(|choice| choice["listingId"].as_str().unwrap_or_default())
        .collect()
}

/// Labels eBay has, or may have, that no listing has shown yet.
pub(crate) async fn open(handler: &Handler<'_>, connection: &str) -> Result<Vec<Open>, Error> {
    let rows = handler.rows(OPEN, &[&connection]).await?;
    let open = rows.iter().map(|row| {
        Ok(Open {
            listing_id: get(row, "listingId")?,
            label: get(row, "label")?,
            looks: get(row, "looks")?,
        })
    });
    open.collect()
}

/// One connection's labels that are due for a look at their listings.
pub(crate) struct Look {
    pub connection: String,
    pub account: String,
    pub listings: Vec<String>,
}

impl Look {
    /// Takes them. Until the look is counted it stands as one that did not work, and comes
    /// round again after a wait that grows each time.
    pub async fn take(handler: &Handler<'_>, environment: &str) -> Result<Option<Self>, Error> {
        let waits = FAILED_LOOK.as_slice();
        let rows = handler.rows(CLAIM_LOOK, &[&environment, &waits]).await?;
        let due = rows.first().map(|row| {
            Ok(Self {
                connection: get(row, "connectionId")?,
                account: get(row, "accountId")?,
                listings: get(row, "listingIds")?,
            })
        });
        due.transpose()
    }

    /// Has the connection's other labels wait at least as long, so they share the next look.
    pub async fn delay(&self, handler: &Handler<'_>) -> Result<(), Error> {
        handler
            .run(DELAY_LOOKS, &[&self.connection, &self.listings])
            .await?;
        Ok(())
    }

    /// Counts a look that read the seller's listings, and plans the one after it.
    pub async fn count(&self, handler: &Handler<'_>) -> Result<(), Error> {
        let waits = READ_BACK.as_slice();
        handler
            .run(COUNT_LOOK, &[&self.connection, &self.listings, &waits])
            .await?;
        Ok(())
    }
}

pub(crate) async fn settle(
    handler: &Handler<'_>,
    connection: &str,
    settled: &[(&str, &'static str)],
) -> Result<(), Error> {
    if settled.is_empty() {
        return Ok(());
    }
    let settled = settled
        .iter()
        .map(|(listing, status)| json!({ "listingId": listing, "status": status }));
    let settled = Value::from_iter(settled).to_string();
    handler
        .run(SETTLE, &[&connection, &settled])
        .await
        .map(drop)
}

/// Removes what belongs to a connection that has ended, and old results.
pub(crate) async fn forget(handler: &Handler<'_>) -> Result<(), Error> {
    for sql in [FORGET_RUNS, FORGET_LABELS] {
        handler.run(sql, &[]).await?;
    }
    Ok(())
}

/// The private SKUs the listing check keeps, which show whether a linked offer is really
/// gone.
pub(crate) async fn skus(
    handler: &Handler<'_>,
    binding: &str,
) -> Result<HashMap<String, String>, Error> {
    let rows = handler.rows(SKUS, &[&binding]).await?;
    let Some(row) = rows.first() else {
        return Ok(HashMap::new());
    };
    let skus: Value = get(row, "skus")?;
    serde_json::from_value(skus).map_err(|_| Error::State)
}

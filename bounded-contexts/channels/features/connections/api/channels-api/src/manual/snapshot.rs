//! Stores a file as a snapshot of one of the seller's lists: `persistTcgplayerExportSnapshot` of
//! `tcgplayer-csv/api/runtime.ts`.

use super::{
    Said,
    sheet::{Pin, Sheet, Surface},
};
use crate::{count, read_on, text};
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_event_store::{Pool, Session, create_id};
use serde_json::{Value, json};

pub const ENDED: &str = "SELECT 1 FROM event_store_events WHERE stream_id=$1 AND event_type='channels.connection.disconnected' LIMIT 1";
pub const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
pub const PINNED: &str = "SELECT connection_id,header,condition_column,pinned_from_snapshot_id,pinned_at FROM channel_export_schema_pins WHERE connection_id=$1 AND provider_key='tcgplayer' AND surface='staged'";
pub const NEXT: &str = "SELECT coalesce(max(snapshot_generation),0)+1 AS next_generation FROM channel_inventory_snapshots WHERE connection_id=$1 AND surface=$2";
pub const PIN: &str = "INSERT INTO channel_export_schema_pins
       (connection_id,provider_key,surface,header,condition_column,pinned_from_snapshot_id,pinned_at)
       VALUES ($1,'tcgplayer','staged',$2::jsonb,$3,$4,$5)";
pub const SNAPSHOT: &str = "INSERT INTO channel_inventory_snapshots
     (snapshot_id,snapshot_generation,connection_id,provider_key,surface,parsed_row_count,completeness,ingested_at,captured_at,captured_at_source,custom_listings)
     VALUES ($1,$2,$3,'tcgplayer',$4,$5,'unverified',$6,$7,$8,$9::jsonb)";
pub const ROWS: &str = "INSERT INTO channel_inventory_snapshot_rows
     (snapshot_id,snapshot_generation,connection_id,provider_key,surface,external_key,condition_text,total_quantity,
      pending_quantity_delta,price_amount_text,price_amount_minor,currency,reference_columns,row_number,ingested_at,captured_at,captured_at_source)
     SELECT $1,$2,$3,'tcgplayer',$4,row.external_key,row.condition_text,row.total_quantity,
            row.pending_quantity_delta,row.price_amount_text,row.price_amount_minor,'USD',row.reference_columns,
            row.row_number,$6,$7,$8
     FROM jsonb_to_recordset($5::jsonb) AS row(
       external_key text,condition_text text,total_quantity integer,pending_quantity_delta integer,
       price_amount_text text,price_amount_minor bigint,reference_columns jsonb,row_number integer
     )";
pub const HELD: &str = "SELECT 1 FROM event_store_streams WHERE stream_id=$1 FOR SHARE";

/// `readSchemaPin`
pub async fn pinned(
    session: &mut Session,
    connection: &str,
    is_locked: bool,
) -> Result<Option<Pin>, Failed> {
    let sql = if is_locked {
        &format!("{PINNED} FOR UPDATE")
    } else {
        PINNED
    };
    let found = read_on(session, sql, &Said::all(&[connection.into()])).await?;
    let Some(row) = found.first() else {
        return Ok(None);
    };
    let header = row.get("header").and_then(Value::as_array);
    let header = header.ok_or_else(rows::unread)?.iter();
    let header = header.map(|name| name.as_str().map(str::to_owned));
    Ok(Some(Pin {
        header: header.collect::<Option<_>>().ok_or_else(rows::unread)?,
        has_condition: text(row, "condition_column")? == "present",
    }))
}

/// A file that was read, and when it was.
pub struct Taken<'a> {
    pub connection: &'a str,
    pub surface: Surface,
    pub file: &'a str,
    pub sheet: &'a Sheet,
    /// [`Sheet::customs`] of a live file.
    pub customs: Option<&'a str>,
    pub at: &'a str,
    pub captured: &'a str,
    /// `capturedAtSource`
    pub said_by: &'static str,
}

/// The snapshot as an answer tells it.
pub async fn store(db: &Pool, taken: &Taken<'_>) -> Result<Value, Failed> {
    let mut session = db.session().await?;
    session.begin().await?;
    let told = taken.store(&mut session).await?;
    session.commit().await?;
    Ok(told)
}

impl Taken<'_> {
    async fn has_ended(&self, session: &mut Session, stream: &str) -> Result<bool, Failed> {
        let ended = session.query(ENDED, &Said::all(&[stream.into()])).await?;
        Ok(!ended.is_empty())
    }

    /// What both the snapshot and its rows are stored with. They differ in the fifth.
    fn said<'s>(&'s self, id: &'s str, generation: &'s str, fifth: &'s str) -> [Said<'s>; 8] {
        [
            id,
            generation,
            self.connection,
            self.surface.name(),
            fifth,
            self.at,
            self.captured,
            self.said_by,
        ]
        .map(Said::from)
    }

    async fn store(&self, session: &mut Session) -> Result<Value, Failed> {
        let ended = || Failed("a connection ended before its file was stored".into());
        let stream = &format!("channels.connection-{}", self.connection);
        if self.has_ended(session, stream).await? {
            return Err(ended());
        }
        let surface = self.surface.name();
        let lock = format!("tcgplayer-snapshot:{}:{surface}", self.connection);
        session
            .query(LOCK, &Said::all(&[lock.as_str().into()]))
            .await?;
        let is_staged = self.surface == Surface::Staged;
        let pin = if is_staged {
            pinned(session, self.connection, true).await?
        } else {
            None
        };
        let is_known = |pin: &Pin| pin.header == self.sheet.header;
        if !pin.as_ref().is_none_or(is_known) {
            return Err(Failed("another file came first and looks otherwise".into()));
        }
        let of = [self.connection, surface].map(Said::from);
        let next = read_on(session, NEXT, &Said::all(&of)).await?;
        let generation = count(next.first().ok_or_else(rows::unread)?, "next_generation")?;
        let id = &create_id("cis");
        if is_staged && pin.is_none() {
            let header = Value::from(self.sheet.header.clone()).to_string();
            let condition = if self.sheet.has_condition() {
                "present"
            } else {
                "absent"
            };
            let said = [self.connection, &header, condition, id, self.at].map(Said::from);
            session.execute(PIN, &Said::all(&said)).await?;
        }
        let (number, parsed) = (generation.to_string(), self.sheet.count.to_string());
        let mut said = Vec::from(self.said(id, &number, &parsed));
        said.push(Said(self.customs));
        session.execute(SNAPSHOT, &Said::all(&said)).await?;
        let (mut some, mut stored) = (self.sheet.rows(self.file), 0);
        while let Some(rows) = some.some() {
            stored += session
                .execute(ROWS, &Said::all(&self.said(id, &number, &rows)))
                .await?;
        }
        if stored != self.sheet.count as u64 {
            return Err(Failed("a file was not stored whole".into()));
        }
        // Whoever disconnects takes this lock too. It comes last, so that a large file does not hold it long.
        session
            .query(HELD, &Said::all(&[stream.as_str().into()]))
            .await?;
        if self.has_ended(session, stream).await? {
            return Err(ended());
        }
        Ok(json!({
            "kind": "ingested",
            "snapshotId": id,
            "snapshotGeneration": generation,
            "parsedRowCount": self.sheet.count,
        }))
    }
}

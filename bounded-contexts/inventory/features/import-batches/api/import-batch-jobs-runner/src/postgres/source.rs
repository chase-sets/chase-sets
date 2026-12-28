//! The stored source of a job that makes a batch, read one row or one page at a
//! time (`loadCreateBatchJobInput` of api/runtime.ts).
use super::{Error, Handler, Record, query, whole};
use crate::snapshot::{Header, Invalid, SourceRow};
use serde_json::{Value, json};

pub(crate) const HEADER: &str = "SELECT account_id, snapshot_version, snapshot_hash, row_count, source_key, adapter_version, quantity_mode, default_storage_location_id
    FROM inventory_import_batch_job_inputs WHERE input_id = $1 AND account_id = $2";
const ROW: &str =
    "SELECT row_number, snapshot_version, row_hash, snapshot_row, row_index, row_proof
     FROM inventory_import_snapshot_rows WHERE input_id = $1 AND row_number = $2";
/// How many rows a page has at most.
pub(super) const PAGE: usize = 100;
const ROWS: &str =
    "SELECT row_number, snapshot_version, row_hash, snapshot_row, row_index, row_proof
     FROM inventory_import_snapshot_rows WHERE input_id = $1 AND row_number > $2
     ORDER BY row_number LIMIT 100";

impl From<Invalid> for Error {
    fn from(Invalid: Invalid) -> Self {
        Self::State
    }
}

/// Which source a job reads, and the batch it makes of it.
pub(super) struct Source<'a> {
    job: &'a Record,
    pub input: &'a str,
    pub account: &'a str,
    pub batch: &'a str,
}

impl<'a> Source<'a> {
    pub fn of(job: &'a Record) -> Result<Self, Error> {
        let input = job.payload["create"]["inputId"].as_str();
        Ok(Self {
            job,
            input: input.filter(|id| !id.is_empty()).ok_or(Error::State)?,
            account: job.payload["accountId"].as_str().ok_or(Error::State)?,
            batch: batch_of(job).ok_or(Error::State)?,
        })
    }

    pub async fn header(&self, handler: &Handler<'_>) -> Result<Header, Error> {
        let rows = query(handler, HEADER, &[&self.input, &self.account]).await?;
        Ok(Header::read(&whole(rows.first().ok_or(Error::State)?)?)?)
    }

    /// Whether it is the source the job was asked for. An old job does not say.
    pub fn asked(&self, header: &Header) -> bool {
        let asked = &self.job.payload["create"];
        let rows = json!(header.rows);
        asked.get("snapshotVersion").is_none_or(|version| {
            *version == json!(1)
                && asked["snapshotHash"] == json!(header.hash)
                && asked["rowCount"] == rows
                && self.job.progress["total"] == rows
        })
    }

    pub async fn row(
        &self,
        handler: &Handler<'_>,
        header: &Header,
        number: i32,
    ) -> Result<SourceRow, Error> {
        let rows = query(handler, ROW, &[&self.input, &number]).await?;
        Ok(header.row(&whole(rows.first().ok_or(Error::State)?)?)?)
    }

    /// The next rows after `after`.
    pub async fn page(
        &self,
        handler: &Handler<'_>,
        header: &Header,
        after: i32,
    ) -> Result<Vec<SourceRow>, Error> {
        let rows = query(handler, ROWS, &[&self.input, &after]).await?;
        let read = |row| Ok(header.row(&whole(row)?)?);
        rows.iter().map(read).collect()
    }
}

/// `requireCreateBatchId`.
pub(super) fn batch_of(job: &Record) -> Option<&str> {
    let batch = match &job.payload["create"]["batchId"] {
        Value::Null => &job.payload["batchId"],
        batch => batch,
    };
    batch.as_str().filter(|id| !id.is_empty())
}

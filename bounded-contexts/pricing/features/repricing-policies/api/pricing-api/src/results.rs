//! The files of bulk prices: one to fill in, and what became of each row of an upload. `template.csv`
//! and `results.csv` of `bulk-reprice-ingestion/api/route.ts`, `domain/csv.ts`, and `listJobRows` of
//! `api/runtime.ts`.

use crate::{
    Row,
    bulk::{self, NOT_FOUND},
    cancel::Outcome,
    counted, text,
    upload::Line,
};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, File,
    csv::{self, Lines, Quotes, Style},
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::Value;
use std::borrow::Cow;

const TEMPLATE_NAME: &str = "chase-sets-bulk-reprice-template.csv";
pub const TEMPLATE: &str = "sellerSku,listingId,newPrice\nABC-123,,12.99";

pub const HEADERS: [&str; 8] = [
    "rowNumber",
    "sellerSku",
    "listingId",
    "requestedPrice",
    "resolvedListingId",
    "previousPrice",
    "outcome",
    "errorMessage",
];

/// `spreadsheetSafeCsvCell`
const STYLE: Style = Style {
    quotes: Quotes::Needed,
    guarded: &['=', '+', '-', '@', '\t', '\r', '\n'],
};

/// How many rows one statement reads, and one chunk of the file holds.
const PAGE: i64 = 2_000;

/// `listBulkRepriceRows`, a page at a time. While a job goes on, only its known results are told.
const STORED: &str = "SELECT row_number, seller_sku, listing_id, \
        requested_price_amount::text AS requested_price_amount, resolved_listing_id, \
        previous_price_amount::text AS previous_price_amount, outcome, error_message, NULL::jsonb AS line \
    FROM pricing_bulk_reprice_rows \
    WHERE job_id = $1 AND row_number > $2 AND ($4 OR outcome <> 'unconfirmed') \
    ORDER BY row_number LIMIT $3";

/// The rows of an upload that have no result, as they were sent.
const UNTOLD: &str = "SELECT (sent.line->>'rowNumber')::integer AS row_number, NULL, NULL, NULL, NULL, NULL, NULL, \
        NULL, sent.line \
    FROM pricing_bulk_reprice_job_inputs AS input CROSS JOIN LATERAL jsonb_array_elements(input.rows) AS sent (line) \
    WHERE input.input_id = $5 AND (sent.line->>'rowNumber')::integer > $2 \
        AND NOT EXISTS (SELECT 1 FROM pricing_bulk_reprice_rows AS stored \
            WHERE stored.job_id = $1 AND stored.row_number = (sent.line->>'rowNumber')::integer) \
    ORDER BY 1 LIMIT $3";

const COUNT: &str =
    "SELECT COUNT(*)::text AS count FROM pricing_bulk_reprice_rows WHERE job_id = $1";

/// `GET /account/bulk-reprice/template.csv`
pub async fn template(db: &Pool) -> Result<Answer, Failed> {
    Ok(match bulk::policy(db).await? {
        Ok(_) => Answer::file(File::whole(csv::MEDIA, TEMPLATE_NAME, TEMPLATE)),
        Err(missing) => missing,
    })
}

/// `GET /account/bulk-reprice/jobs/{jobId}/results.csv`
pub async fn results(db: &Pool, caller: Option<&Caller>, id: &str) -> Result<Answer, Failed> {
    if let Err(missing) = bulk::policy(db).await? {
        return Ok(missing);
    }
    let caller = match bulk::seller(caller) {
        Ok(caller) => caller,
        Err(refused) => return Ok(refused),
    };
    let Some(job) = bulk::find(db, &caller.account_id, id).await? else {
        return Ok(Answer::error(StatusCode::NOT_FOUND, "not_found", NOT_FOUND));
    };
    let from = Reading {
        db: db.clone(),
        job: id.to_owned(),
        is_ended: bulk::is_ended(text(&job, "status")?),
        untold: untold(db, &job, id).await?,
        after: None,
    };
    let name = format!("bulk-reprice-{id}-results.csv");
    let file = File::in_chunks(csv::MEDIA, name, from, Reading::page).await?;
    Ok(Answer::file(file))
}

/// The upload of a job that an older release ended without a result for every row. Those rows are told
/// from the upload.
async fn untold(db: &Pool, job: &Row, id: &str) -> Result<Option<String>, Failed> {
    let sent = job.get("row_count").and_then(Value::as_i64);
    let Some(sent) = sent.filter(|_| job["status"].as_str().is_some_and(bulk::is_ended)) else {
        return Ok(None);
    };
    let stored = rows::all(db, COUNT, &[Bind::Text(id)]).await?;
    let stored = counted(stored.first().ok_or_else(rows::unread)?, "count")?;
    Ok((stored < sent)
        .then(|| job["input_id"].as_str().map(str::to_owned))
        .flatten())
}

/// Where a page of a file begins.
struct Reading {
    db: Pool,
    job: String,
    is_ended: bool,
    untold: Option<String>,
    /// The row the last page ended with.
    after: Option<i64>,
}

impl Reading {
    async fn page(self) -> Result<(bytes::Bytes, Option<Self>), Failed> {
        let mut binds = vec![
            Bind::Text(&self.job),
            Bind::Whole(self.after.unwrap_or(i64::MIN)),
            Bind::Whole(PAGE),
            Bind::Flag(self.is_ended),
        ];
        let rows = match &self.untold {
            None => rows::all(&self.db, STORED, &binds).await?,
            Some(input) => {
                binds.push(Bind::Text(input));
                let sql =
                    format!("({STORED}) UNION ALL ({UNTOLD}) ORDER BY row_number LIMIT $3");
                rows::all(&self.db, &sql, &binds).await?
            }
        };
        let mut lines = match self.after {
            None => {
                let mut lines = Lines::new(STYLE);
                lines.add(HEADERS);
                lines
            }
            Some(_) => Lines::more(STYLE),
        };
        for row in &rows {
            tell(&mut lines, row)?;
        }
        let last = rows.last().map(|row| counted(row, "row_number"));
        let after = last.transpose()?.filter(|_| rows.len() as i64 == PAGE);
        let next = after.map(|after| Self {
            after: Some(after),
            ..self
        });
        Ok((lines.into_bytes(), next))
    }
}

fn tell(lines: &mut Lines, row: &Row) -> Result<(), Failed> {
    let number = counted(row, "row_number")?.to_string();
    let of = |column: &str| row.get(column).and_then(Value::as_str).unwrap_or_default();
    if row["line"].is_null() {
        lines.add([
            number.as_str(),
            of("seller_sku"),
            of("listing_id"),
            of("requested_price_amount"),
            of("resolved_listing_id"),
            of("previous_price_amount"),
            of("outcome"),
            of("error_message"),
        ]);
        return Ok(());
    }
    let line: Line = rows::read(row["line"].clone())?;
    let told = Outcome::of(&line, false);
    lines.add([
        Cow::from(number),
        told.seller_sku.unwrap_or_default().into(),
        told.listing_id.unwrap_or_default().into(),
        told.requested.unwrap_or_default().into(),
        "".into(),
        "".into(),
        told.outcome.into(),
        told.message.into(),
    ]);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_row_is_told_as_it_is_stored_or_as_it_was_sent() {
        let mut lines = Lines::new(STYLE);
        for row in [
            json!({
                "row_number": 1, "seller_sku": "=A,1", "listing_id": null, "requested_price_amount": "5.00",
                "resolved_listing_id": "lst_1", "previous_price_amount": "4.50", "outcome": "applied",
                "error_message": null, "line": null,
            }),
            json!({ "row_number": 2, "line": {
                "rowNumber": 2, "sellerSku": "B", "listingId": null, "newPriceAmount": "5",
                "validationErrors": [],
            } }),
            json!({ "row_number": 3, "line": {
                "rowNumber": 3, "sellerSku": null, "listingId": null, "newPriceAmount": "-x",
                "validationErrors": ["One.", "Two."],
            } }),
        ] {
            tell(&mut lines, row.as_object().unwrap()).unwrap();
        }
        let told = String::from_utf8(lines.into_bytes().to_vec()).unwrap();
        assert_eq!(
            told,
            "1,\"'=A,1\",,5.00,lst_1,4.50,applied,\n\
            2,B,,5.00,,,unconfirmed,We couldn't confirm this price. Check the listing before you upload it again.\n\
            3,,,,,,failed,One. Two."
        );
    }
}

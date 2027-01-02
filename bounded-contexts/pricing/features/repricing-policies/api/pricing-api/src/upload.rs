//! Prices a seller sends as a list: `POST /account/bulk-reprice`. It is `enqueueJob` of
//! `bulk-reprice-ingestion/api/runtime.ts` behind its route, with the rows of `domain/csv.ts`. A
//! worker sends the prices.

use crate::{
    bulk::{self, QUEUE},
    jobs::{Job, uuid},
    maker::Maker,
    policy::Bulk,
};
use chase_sets_api_mounts::{
    Answer, Call, Failed, coerce,
    form::{Entry, Form},
    money,
    rows::{self, Bind},
};
use chase_sets_event_store::{DbError, Param, Pool, Session, Type, column, room::Most};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// A larger one is left to the TypeScript API before it counts as an upload. A page sends a file of at most
/// 16 MiB as a text in JSON, where a character can take two, and 34 MiB is what that API takes.
pub const LARGEST: Most = Most {
    usual: 10 * 1024 * 1024,
    ever: 34 * 1024 * 1024,
};

pub const LIMITED: &str = "Too many bulk reprice uploads. Try again shortly.";
pub const UNREAD: &str = "Request failed.";
pub const EMPTY: &str = "Upload contains no rows.";
pub const UNNAMED: &str = "The upload attempt identity is invalid.";
pub const USED: &str =
    "This upload attempt was already used for different rows. Start a new upload attempt.";
pub const ACTIVE: &str = "This account already has an active bulk reprice job. Wait for it to finish, or cancel it, before starting another.";
pub const QUEUED: &str = "Bulk reprice job queued.";
const NAMELESS: &str = "Row must include a sellerSku or a listingId.";
const PRICELESS: &str = "Row is missing a new price.";

/// `checkBulkRepriceCreateRateLimit`: counts a request, also one that is refused then.
const COUNT: &str = "WITH bucket AS ( \
        INSERT INTO pricing_bulk_reprice_create_rate_limit_buckets \
            (account_id, request_count, window_started_at, updated_at) \
        VALUES ($1, 1, now(), now()) \
        ON CONFLICT (account_id) DO UPDATE SET \
            request_count = CASE \
                WHEN pricing_bulk_reprice_create_rate_limit_buckets.window_started_at \
                    + ($2::text || ' milliseconds')::interval <= now() THEN 1 \
                ELSE pricing_bulk_reprice_create_rate_limit_buckets.request_count + 1 \
            END, \
            window_started_at = CASE \
                WHEN pricing_bulk_reprice_create_rate_limit_buckets.window_started_at \
                    + ($2::text || ' milliseconds')::interval <= now() THEN now() \
                ELSE pricing_bulk_reprice_create_rate_limit_buckets.window_started_at \
            END, \
            updated_at = now() \
        RETURNING request_count, window_started_at \
    ) \
    SELECT request_count, \
        GREATEST( \
            CEIL(EXTRACT(EPOCH FROM (window_started_at + ($2::text || ' milliseconds')::interval - now())))::integer, \
            1 \
        ) \
    FROM bucket";

const KEEP: &str = "INSERT INTO pricing_bulk_reprice_job_inputs \
        (input_id, account_id, rows, row_count, source_filename, created_at) \
    VALUES ($1, $2, $3::jsonb, $4, $5, now()) \
    ON CONFLICT (input_id) DO NOTHING";

/// Rows that no job is of.
const DISCARD: &str = "DELETE FROM pricing_bulk_reprice_job_inputs AS input \
    WHERE input.input_id = $1 \
        AND NOT EXISTS ( \
            SELECT 1 FROM pricing_bulk_reprice_jobs AS job WHERE job.payload->>'inputId' = input.input_id \
        )";

fn refused(message: &str) -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, "validation_failed", message)
}

/// `BulkRepriceInputRow`, in the order its members are stored and hashed in.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Line {
    pub row_number: i32,
    pub seller_sku: Option<String>,
    pub listing_id: Option<String>,
    pub new_price_amount: Option<String>,
    pub validation_errors: Vec<String>,
}

impl Line {
    /// `validateRow`
    fn of(row_number: usize, [sku, listing, price]: [&str; 3]) -> Self {
        let said = |text: &str| Some(js::trim(text).to_owned()).filter(|text| !text.is_empty());
        let [seller_sku, listing_id, written] = [sku, listing, price].map(said);
        let new_price_amount = written.as_deref().map(|price| in_cents(price).to_owned());
        let mut validation_errors = Vec::new();
        if seller_sku.is_none() && listing_id.is_none() {
            validation_errors.push(NAMELESS.to_owned());
        }
        match new_price_amount.as_deref().zip(written) {
            None => validation_errors.push(PRICELESS.to_owned()),
            Some((price, written)) if is_finer_than_cents(price) => {
                validation_errors
                    .push(format!("New price '{written}' has more than two decimals."));
            }
            Some((price, written)) if money::cents(price).is_none_or(|cents| cents <= 0) => {
                validation_errors.push(format!(
                    "New price '{written}' is not a valid positive money amount at or below 9999999999.99."
                ));
            }
            Some(_) => {}
        }
        Self {
            // A body cannot hold as many rows as this can count.
            row_number: i32::try_from(row_number).unwrap_or(i32::MAX),
            seller_sku,
            listing_id,
            new_price_amount,
            validation_errors,
        }
    }
}

/// Whether a text is digits alone, and at least one.
fn is_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|of| of.is_ascii_digit())
}

/// A price without the zeros behind its second decimal, which say nothing.
fn in_cents(price: &str) -> &str {
    let Some((_, decimals)) = price.rsplit_once('.') else {
        return price;
    };
    match decimals.split_at_checked(2) {
        Some((cents, zeros)) if is_digits(cents) && zeros.bytes().all(|of| of == b'0') => {
            &price[..price.len() - zeros.len()]
        }
        _ => price,
    }
}

/// Whether an amount has a third decimal.
fn is_finer_than_cents(price: &str) -> bool {
    price.split_once('.').is_some_and(|(whole, decimals)| {
        is_digits(whole) && is_digits(decimals) && decimals.len() > 2
    })
}

/// `parseRecords`. A quote anywhere begins or ends a part in which commas and lines are text.
fn records(text: &str) -> Vec<Vec<String>> {
    let (mut records, mut record, mut value) = (Vec::new(), Vec::new(), String::new());
    let mut is_quoted = false;
    let mut chars = text.chars().peekable();
    while let Some(next) = chars.next() {
        match next {
            '"' if is_quoted && chars.next_if_eq(&'"').is_some() => value.push('"'),
            '"' => is_quoted = !is_quoted,
            ',' if !is_quoted => record.push(std::mem::take(&mut value)),
            '\n' | '\r' if !is_quoted => {
                if next == '\r' {
                    chars.next_if_eq(&'\n');
                }
                record.push(std::mem::take(&mut value));
                records.push(std::mem::take(&mut record));
            }
            next => value.push(next),
        }
    }
    if !value.is_empty() || !record.is_empty() {
        record.push(value);
        records.push(record);
    }
    records
}

/// `parseBulkRepriceCsv`. A row is numbered as in the file, where the first line names the columns.
fn of_csv(text: &str) -> Vec<Line> {
    let records = records(text);
    let Some((names, records)) = records.split_first() else {
        return Vec::new();
    };
    let names: Vec<_> = names
        .iter()
        .map(|name| js::trim(name).to_lowercase())
        .collect();
    let columns = ["sellersku", "listingid", "newprice"]
        .map(|column| names.iter().position(|name| name == column));
    let said = |record: &&Vec<String>| record.iter().any(|value| !js::trim(value).is_empty());
    let numbered = (2..).zip(records).filter(|(_, record)| said(record));
    numbered
        .map(|(number, record)| {
            let value = |at: Option<usize>| at.and_then(|at| record.get(at)).map_or("", |it| it);
            Line::of(number, columns.map(value))
        })
        .collect()
}

/// `parseBulkRepriceJsonRows`
fn of_json(rows: &[Value]) -> Vec<Line> {
    let text = |row: &Value, name: &str| match row.get(name) {
        Some(Value::String(text)) => text.clone(),
        Some(price @ Value::Number(_)) if name == "newPriceAmount" => {
            coerce::string(price).unwrap_or_default()
        }
        _ => String::new(),
    };
    let numbered = (1..).zip(rows);
    numbered
        .map(|(number, row)| {
            let [sku, listing, price] =
                ["sellerSku", "listingId", "newPriceAmount"].map(|name| text(row, name));
            Line::of(number, [&sku, &listing, &price])
        })
        .collect()
}

/// What a request sends, and the name of the file it is from.
#[derive(Debug, PartialEq)]
struct Sent {
    lines: Vec<Line>,
    file: Option<String>,
}

impl Sent {
    /// `parseCreateJobRequest`. None for a request that cannot be read.
    fn read(content_type: &str, body: &[u8]) -> Option<Self> {
        if content_type.contains("multipart/form-data") {
            let form = Form::read(content_type, body)?;
            let (text, file) = match form.get("file") {
                Some(Entry::File(file)) => (file.text(), Some(file.name.to_owned())),
                _ => {
                    let file = js::trim(&form.text("sourceFilename")).to_owned();
                    (form.text("csvText"), Some(file).filter(|it| !it.is_empty()))
                }
            };
            return Some(Self {
                lines: of_csv(&text),
                file,
            });
        }
        // A body that is not JSON sends nothing.
        let body = coerce::parse(body).unwrap_or_else(|| json!({}));
        if body.is_null() {
            return None;
        }
        let text = |name: &str| body.get(name).and_then(Value::as_str);
        let lines = match text("csvText").filter(|text| !text.is_empty()) {
            Some(text) => of_csv(text),
            None => {
                let rows = body.get("rows").and_then(Value::as_array);
                of_json(rows.map_or(&[], Vec::as_slice))
            }
        };
        Some(Self {
            lines,
            file: text("sourceFilename").map(str::to_owned),
        })
    }
}

/// `bulkRepriceAttempt`: one job for an account and the key its request has. The rows are named by what
/// they are too, so another request with that key can never replace those of the first.
struct Attempt {
    job: String,
    input: String,
    rows_hash: String,
}

fn sha256(text: &str) -> String {
    let digest = Sha256::digest(text);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

impl Attempt {
    fn of(account: &str, key: &str, rows: &str) -> Option<Self> {
        let is_one = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_');
        if !(22..=128).contains(&key.len()) || !key.bytes().all(is_one) {
            return None;
        }
        let named = sha256(&js::stringify(&json!([
            "bulk-reprice-attempt",
            account,
            key
        ])));
        let named = &named[..40];
        let rows_hash = sha256(&format!("[\"bulk-reprice-rows\",{rows}]"));
        Some(Self {
            job: format!("job_bri_{named}"),
            input: format!("bri_{named}_{}", &rows_hash[..24]),
            rows_hash,
        })
    }
}

/// For how many seconds an account has to wait that sent more than it may.
async fn limited(db: &Pool, account: &str, policy: Bulk) -> Result<Option<i64>, Failed> {
    let window = policy.window_ms.to_string();
    let of: [Param<'_>; 2] = [(&account, Type::TEXT), (&window, Type::TEXT)];
    let rows = db.session().await?.query(COUNT, &of).await?;
    let row = rows.first().ok_or_else(rows::unread)?;
    let (count, seconds): (i32, i32) = (column(row, 0)?, column(row, 1)?);
    Ok((i64::from(count) > policy.most_uploads).then_some(seconds.into()))
}

/// `POST /account/bulk-reprice`
pub async fn start(db: &Pool, call: Call) -> Result<Answer, Failed> {
    let policy = match bulk::policy(db).await? {
        Ok(policy) => policy,
        Err(missing) => return Ok(missing),
    };
    let maker = match bulk::seller(call.caller.as_ref()) {
        Ok(caller) => Maker::new(caller, call.trace.clone(), call.commits.clone()),
        Err(refused) => return Ok(refused),
    };
    let account = maker.account();
    if let Some(seconds) = limited(db, account, policy).await? {
        let status = StatusCode::TOO_MANY_REQUESTS;
        return Ok(Answer::error(status, "rate_limited", LIMITED).retry_after(seconds));
    }
    let key = call.header("idempotency-key").filter(|key| !key.is_empty());
    let content_type = call.header("content-type").unwrap_or_default();
    let body = match call.body.read_up_to(LARGEST.here()).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let Some(Sent { lines, file }) = Sent::read(&content_type, &body) else {
        return Ok(refused(UNREAD));
    };
    drop(body);
    let count = i32::try_from(lines.len()).unwrap_or(i32::MAX);
    if count == 0 {
        return Ok(refused(EMPTY));
    }
    if i64::from(count) > policy.most_rows {
        let most = policy.most_rows;
        return Ok(refused(&format!(
            "Upload has {count} rows, which exceeds the {most}-row limit per upload."
        )));
    }
    let unwritten = |_| Failed("the rows of an upload could not be written".into());
    let rows = serde_json::to_string(&lines).map_err(unwritten)?;
    drop(lines);
    let attempt = match key {
        None => None,
        Some(key) => match Attempt::of(account, &key, &rows) {
            Some(attempt) => Some(attempt),
            None => return Ok(refused(UNNAMED)),
        },
    };
    if let Some(attempt) = &attempt
        && let Some(answer) = adopted(db, account, attempt).await?
    {
        return Ok(answer);
    }
    let input = match &attempt {
        Some(attempt) => attempt.input.clone(),
        None => format!("bri_{}", uuid()),
    };
    let of: [Param<'_>; 5] = [
        (&input, Type::TEXT),
        (&account, Type::TEXT),
        (&rows, Type::TEXT),
        (&count, Type::INT4),
        (&file, Type::TEXT),
    ];
    db.session().await?.execute(KEEP, &of).await?;

    let error = match queue(db, &maker, attempt.as_ref(), &input, count).await {
        Ok(job) => return Ok(Answer::new(StatusCode::ACCEPTED, job)),
        Err(error) => error,
    };
    // The same request may have been first, or this one's answer was lost.
    if let Some(attempt) = &attempt
        && let Some(answer) = adopted(db, account, attempt).await?
    {
        return Ok(answer);
    }
    let _ = rows::all(db, DISCARD, &[Bind::Text(&input)]).await;
    match error {
        // No other job has this one's id, so what is there twice is the account's active one.
        DbError::Refused(code) if code == "23505" => Ok(refused(ACTIVE)),
        error => Err(error.into()),
    }
}

/// The job that this attempt already started, unless it was of other rows.
async fn adopted(db: &Pool, account: &str, attempt: &Attempt) -> Result<Option<Answer>, Failed> {
    let Some(job) = bulk::find(db, account, &attempt.job).await? else {
        return Ok(None);
    };
    if job["rows_hash"] != attempt.rows_hash.as_str() {
        let status = StatusCode::CONFLICT;
        return Ok(Some(Answer::error(status, "attempt_conflict", USED)));
    }
    let job = bulk::counts(db, job).await?;
    Ok(Some(Answer::new(StatusCode::ACCEPTED, job)))
}

async fn queue(
    db: &Pool,
    maker: &Maker,
    attempt: Option<&Attempt>,
    input: &str,
    count: i32,
) -> Result<Value, DbError> {
    let mut payload = json!({ "accountId": maker.account(), "inputId": input, "rowCount": count });
    if let Some(attempt) = attempt {
        payload["rowsHash"] = attempt.rows_hash.as_str().into();
    }
    let id = match attempt {
        Some(attempt) => attempt.job.clone(),
        None => format!("job_{}", uuid()),
    };
    let progress = json!({ "phase": "queued", "completed": 0, "total": count, "message": QUEUED });
    let job = Job {
        id: &id,
        kind: "bulk-reprice",
        shown: "bulk-reprice",
        payload: &payload,
        progress: &progress,
        context: &maker.json(),
    };
    let mut session: Session = db.session().await?;
    session.begin().await?;
    let told = QUEUE.add(&mut session, job).await?;
    session.commit().await?;
    Ok(told)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(row_number: i32, said: [Option<&str>; 3], errors: &[&str]) -> Line {
        let [seller_sku, listing_id, new_price_amount] = said.map(|it| it.map(str::to_owned));
        Line {
            row_number,
            seller_sku,
            listing_id,
            new_price_amount,
            validation_errors: errors.iter().map(|it| (*it).to_owned()).collect(),
        }
    }

    const FORM: &str = "multipart/form-data; boundary=x-1";

    fn form(parts: &[(&str, &str)]) -> Vec<u8> {
        let parts = parts.iter().map(|(said, text)| {
            format!("--x-1\r\nContent-Disposition: form-data; {said}\r\n\r\n{text}\r\n")
        });
        (parts.collect::<String>() + "--x-1--\r\n").into_bytes()
    }

    #[test]
    fn a_file_is_read_line_by_line() {
        let text = concat!(
            "\u{feff} NewPrice ,other,SELLERSKU,\"listingId\"\r\n",
            "12.5,,  A-1 ,\n",
            " , ,\r",
            "\"1,000\",x,\"a \"\"b\"\"\nc\",lst_1,more\n",
            "0.00\n",
            ",,,lst_2",
        );
        let bad = |price: &str| {
            format!(
                "New price '{price}' is not a valid positive money amount at or below 9999999999.99."
            )
        };
        let lines = [
            line(2, [Some("A-1"), None, Some("12.5")], &[]),
            line(
                4,
                [Some("a \"b\"\nc"), Some("lst_1"), Some("1,000")],
                &[&bad("1,000")],
            ),
            line(5, [None, None, Some("0.00")], &[NAMELESS, &bad("0.00")]),
            line(6, [None, Some("lst_2"), None], &[PRICELESS]),
        ];
        assert_eq!(of_csv(text), lines);
        for empty in ["", "sellerSku,newPrice", "sellerSku,newPrice\n\n , \n"] {
            assert_eq!(of_csv(empty), [], "{empty:?}");
        }
        // Without its columns a file has rows that say nothing.
        let unnamed = [line(2, [None; 3], &[NAMELESS, PRICELESS])];
        assert_eq!(of_csv("a,b\n1,2"), unnamed);
    }

    #[test]
    fn a_price_is_a_positive_amount_of_money() {
        let is_one = |price: &str| Line::of(1, ["A", "", price]).validation_errors.is_empty();
        for price in ["0.01", "5", "007.5", "9999999999.99"] {
            assert!(is_one(price), "{price}");
        }
        for price in [
            "0",
            "-1",
            "+1",
            "1.",
            ".5",
            "1.234",
            "1e3",
            "10000000000",
            "\u{661}",
        ] {
            assert!(!is_one(price), "{price}");
        }
    }

    #[test]
    fn a_price_is_kept_without_zeros_behind_its_cents() {
        let of = |price: &str| Line::of(1, ["A", "", price]);
        for (price, kept) in [
            (" 0.3500 ", "0.35"),
            ("1050.0000", "1050.00"),
            ("12.500", "12.50"),
            ("4.5000000", "4.50"),
            ("9999999999.9900", "9999999999.99"),
            ("5.0", "5.0"),
        ] {
            assert_eq!(of(price), line(1, [Some("A"), None, Some(kept)], &[]));
        }
        for price in ["10.505", "0.3501", "1.234000", "0.0049", "10000000000.001"] {
            let finer = format!("New price '{price}' has more than two decimals.");
            assert_eq!(
                of(price),
                line(1, [Some("A"), None, Some(price)], &[&finer])
            );
        }
        for (price, kept) in [
            ("0.0000", "0.00"),
            ("10000000000.0000", "10000000000.00"),
            ("1,050.0000", "1,050.00"),
            ("$1.2300", "$1.23"),
            ("1.2.3400", "1.2.34"),
            (".5000", ".50"),
            (".505", ".505"),
            ("-1.0000", "-1.00"),
            ("5.", "5."),
            ("1.\u{661}\u{661}00", "1.\u{661}\u{661}00"),
        ] {
            let bad = format!(
                "New price '{price}' is not a valid positive money amount at or below 9999999999.99."
            );
            assert_eq!(of(price), line(1, [Some("A"), None, Some(kept)], &[&bad]));
        }
    }

    #[test]
    fn a_request_can_list_its_rows() {
        let body = json!({
            "csvText": "",
            "rows": [
                { "sellerSku": " A ", "newPriceAmount": 12.5 },
                { "sellerSku": 5, "listingId": "lst_1", "newPriceAmount": "3" },
                null,
                { "listingId": "lst_2", "newPriceAmount": 1e21 },
            ],
            "sourceFilename": "",
        });
        let sent = Sent::read("application/json", body.to_string().as_bytes()).unwrap();
        let large =
            "New price '1e+21' is not a valid positive money amount at or below 9999999999.99.";
        let lines = [
            line(1, [Some("A"), None, Some("12.5")], &[]),
            line(2, [None, Some("lst_1"), Some("3")], &[]),
            line(3, [None; 3], &[NAMELESS, PRICELESS]),
            line(4, [None, Some("lst_2"), Some("1e+21")], &[large]),
        ];
        assert_eq!(sent.lines, lines);
        assert_eq!(sent.file.as_deref(), Some(""));
    }

    #[test]
    fn a_request_says_what_it_is_from() {
        let csv = "sellerSku,newPrice\nA,1";
        let one = |file: Option<&str>| Sent {
            lines: of_csv(csv),
            file: file.map(str::to_owned),
        };
        let json = json!({ "csvText": csv, "rows": [{}], "sourceFilename": 5 }).to_string();
        for (content_type, body, sent) in [
            ("", json.into_bytes(), one(None)),
            (
                FORM,
                form(&[("name=file; filename=a.csv", csv), ("name=csvText", "x")]),
                one(Some("a.csv")),
            ),
            (
                FORM,
                form(&[("name=file", "x"), ("name=csvText", csv)]),
                one(None),
            ),
            (
                FORM,
                form(&[("name=csvText", csv), ("name=sourceFilename", " a.csv ")]),
                one(Some("a.csv")),
            ),
        ] {
            assert_eq!(Sent::read(content_type, &body), Some(sent));
        }
        for (content_type, body) in [("", "null"), (FORM, "{}"), ("multipart/form-data", "{}")] {
            assert_eq!(Sent::read(content_type, body.as_bytes()), None, "{body}");
        }
        for body in ["", "{", "5", "[]", "{}", r#"{"rows":{}}"#] {
            let nothing = Sent {
                lines: Vec::new(),
                file: None,
            };
            assert_eq!(Sent::read("", body.as_bytes()), Some(nothing), "{body}");
        }
    }

    #[test]
    fn an_attempt_names_its_job_and_its_rows() {
        let key = "attempt-key-0123456789";
        let rows = serde_json::to_string(&[line(1, [Some("A"), None, Some("5")], &[])]).unwrap();
        assert_eq!(
            rows,
            r#"[{"rowNumber":1,"sellerSku":"A","listingId":null,"newPriceAmount":"5","validationErrors":[]}]"#
        );
        let one = Attempt::of("acc_1", key, &rows).unwrap();
        // As `bulkRepriceAttempt` names them.
        assert_eq!(one.job, "job_bri_fafbe7b2b4ce24cb7bf55e3624d45ed32f29d4e0");
        assert_eq!(
            one.input,
            "bri_fafbe7b2b4ce24cb7bf55e3624d45ed32f29d4e0_20df4ecff983d973f0115dc3"
        );
        assert_eq!(
            one.rows_hash,
            "20df4ecff983d973f0115dc334533b4cdc1566e69e92f540093f8fc5215b3b59"
        );
        for key in [
            "",
            "short",
            "has a space in it 0123456789",
            &"a".repeat(129),
        ] {
            assert!(Attempt::of("acc_1", key, &rows).is_none(), "{key}");
        }
    }
}

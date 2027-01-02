//! A file that a seller sends to have it checked: `POST /import-batches` of `import-batches/api/route.ts`
//! and `enqueueCreateBatchJob` of its `runtime.ts`. It is read as a whole and kept row by row, and an
//! import job checks each of them from there.

use crate::{
    jobs::{self, Job, snapshot},
    mutations::{self, Attempt, Making, Step, Stop, Work, text as bind},
    refused,
};
use chase_sets_api_mounts::{
    Answer, Call, Caller, Commits, Failed,
    form::{Entry, Form},
    rows,
};
use chase_sets_event_store::{
    Pool, Session, Trace, Type, create_id,
    room::{self, Most},
};
use chase_sets_inventory_import_batch_jobs_runner::{
    conflicts::{Conflict, Conflicts},
    csv::{Sheet, Unread},
    intake::{self, File, Given, Refused, Snapshot, prepare},
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde::{Deserialize, Deserializer, de};
use serde_json::{Value, json};
use std::{borrow::Cow, collections::HashSet, fmt, sync::Arc};
use tokio::{sync::mpsc, task};

/// A larger file is left to the TypeScript API, which takes up to 18 MiB. This much leaves room for the
/// hashes of its rows in what one request may hold.
pub const LARGEST: Most = Most {
    usual: 8 * 1024 * 1024,
    ever: 18 * 1024 * 1024,
};

pub const KIND: &str = "create-snapshot-v1";
pub const QUEUED: &str = "Import validation queued.";
pub const UNREAD: &str =
    "We couldn't read this import. Check the file and where it is from, then try again.";
pub const ENCODING: &str = "We couldn't read some of the characters in this file. Save it again as CSV UTF-8, then upload it.";
pub const EMPTY: &str =
    "There are no items in this file. It needs a row of column names, then one row for each item.";

const PARTS: [&str; 6] = [
    "file",
    "csvText",
    "sourceFilename",
    "sourceKey",
    "quantityMode",
    "defaultStorageLocationId",
];

/// How many units a statement adds.
const UNITS: usize = 2_000;

pub const KEEP: &str = "INSERT INTO inventory_import_batch_job_inputs \
    (input_id, account_id, snapshot_version, snapshot_hash, row_count, source_key, adapter_version, quantity_mode, default_storage_location_id, created_at) \
    VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8, now())";
pub const KEEP_ROWS: &str = "INSERT INTO inventory_import_snapshot_rows (input_id, row_number, snapshot_version, row_hash, snapshot_row, row_index, row_proof) \
    SELECT $1, (kept->'row'->>'rowNumber')::integer, 1, kept->'row'->>'rowFingerprint', kept->'row', (kept->>'index')::integer, kept->'proof' \
    FROM jsonb_array_elements($2::jsonb) AS kept";
pub const OPEN: &str = "INSERT INTO inventory_import_batches \
    (batch_id, account_id, status, source_key, adapter_version, quantity_mode, default_storage_location_id, created_at, updated_at) \
    VALUES ($1, $2, 'uploaded', $3, $4, $5, $6, now(), now())";

/// `POST /import-batches`
pub async fn create(dbs: [&Pool; 2], call: Call) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let attempt = mutations::attempt(call.header(mutations::NAMED));
    let content_type = call.header("content-type").unwrap_or_default();
    let body = match call.body.read_up_to(LARGEST.here()).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    // A large file takes a while, in which its thread answers nobody else.
    let asked = apart(move || Asked::read(&content_type, &body)).await?;
    let mut asked = match asked {
        Ok(asked) => asked,
        Err(answer) => return Ok(answer),
    };
    asked.sent.account.clone_from(&caller.account_id);
    room::makes(asked.sent.needs()).await?;
    let is_named = attempt.is_some();
    let rows = match apart(move || asked.prepare(is_named)).await? {
        Ok(made) => made,
        Err(answer) => return Ok(answer),
    };
    let named = attempt.as_ref();
    match made(dbs, &caller, call.trace, &call.commits, named, rows).await {
        Ok(told) => Ok(Answer::new(StatusCode::ACCEPTED, told)),
        Err(Stop::Refused(_)) => Ok(refused(UNREAD)),
        Err(stop) => stop.answer(),
    }
}

/// What a seller sends as it is kept, once there is room for it, or why it is not taken.
pub async fn read(sent: intake::Sent) -> Result<Result<Snapshot, Refused>, Failed> {
    room::makes(sent.needs()).await?;
    apart(move || prepare(sent)).await
}

/// Leaves a file to the import jobs under the name of the change, and tells of the job and of its batch.
pub async fn made(
    dbs: [&Pool; 2],
    caller: &Caller,
    trace: Option<Trace>,
    commits: &Commits,
    attempt: Option<&Attempt>,
    made: Snapshot,
) -> Result<Value, Stop> {
    let made = Arc::new(made);
    let step = Step {
        path: "",
        family: "import-create",
        target: "draft",
        intent: json!({
            "accountId": js::trim(&caller.account_id),
            "snapshotVersion": 1,
            "snapshotHash": made.header.hash,
        }),
    };
    let mut making = Making::new(dbs, caller, trace, attempt, commits, 0);
    loop {
        let mut work = making.begin().await?;
        let done = make(&mut work, &step, &made).await;
        if let Some(told) = making.finish(work, done).await? {
            return Ok(told);
        }
    }
}

async fn apart<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, Failed> {
    let done = task::spawn_blocking(work).await;
    done.map_err(|_| Failed("an import could not be read".into()))
}

/// What a request sends.
struct Asked {
    sent: intake::Sent,
    /// Whether it is a text without any row.
    is_blank: bool,
}

impl Asked {
    /// Without its account, or what its caller is told of it.
    fn read(content_type: &str, body: &[u8]) -> Result<Self, Answer> {
        let sent = if content_type.contains("multipart/form-data") {
            let form = Form::read(content_type, body).ok_or_else(|| refused(UNREAD))?;
            Sent::of_form(&form)?
        } else {
            Sent::of_json(body).ok_or_else(|| refused(UNREAD))?
        };
        let has_text = sent.text.is_some();
        let set = |text: Option<String>| text.filter(|text| !text.is_empty());
        let location = sent.location.map(|text| js::trim(&text).to_owned());
        let file = match sent.rows {
            Some(rows) => File::Rows(rows),
            None => File::Text(Sheet::read(sent.text.unwrap_or_default())),
        };
        Ok(Self {
            is_blank: has_text && matches!(&file, File::Text(Ok(sheet)) if sheet.count == 0),
            sent: intake::Sent {
                account: String::new(),
                source: sent.source,
                mode: sent.mode,
                location: set(location),
                file,
            },
        })
    }

    /// It as it is kept, or what its caller is told of it.
    fn prepare(self, is_named: bool) -> Result<Snapshot, Answer> {
        let made = if is_named {
            prepare(self.sent)
        } else {
            Err(Refused::Invalid)
        };
        made.map_err(|why| told(why, self.is_blank))
    }
}

/// `unreadImport`, and what the route says of an eBay file.
fn told(why: Refused, is_blank: bool) -> Answer {
    let message = match why {
        Refused::Conflicts(conflicts) => return contradicts(&conflicts),
        Refused::Unread(why) => unread(why),
        Refused::Empty | Refused::Invalid if is_blank => EMPTY.into(),
        Refused::Source | Refused::Empty | Refused::Live | Refused::Row(_) | Refused::Invalid => {
            UNREAD.into()
        }
    };
    refused(&message)
}

pub fn unread(why: Unread) -> Cow<'static, str> {
    match why {
        Unread::Encoding => ENCODING.into(),
        Unread::Large(row) => format!("Row {row} names more than 2,000 columns or is larger than 256 KiB, the most one row may have. Leave out the columns you don't need, then try again.").into(),
        Unread::Headers(row) => format!("The column names in row {row} need fixing. Give every column a name, and use each name only once.").into(),
        Unread::Columns(row) => format!("Row {row} doesn't have the same number of columns as the first row. Put quotes around any value with a comma in it, then try again.").into(),
        Unread::Quotes(row, _) => format!("The quotes in row {row} don't match up. Put quotes around the whole value and double any quote inside it, then try again.").into(),
    }
}

/// `ebayProblem`
pub fn problem(conflict: Conflict) -> String {
    match conflict {
        Conflict::Parent(row) => format!(
            "Row {row} looks like a listing template parent row. Remove that row and import again."
        ),
        Conflict::Notation(row) => format!(
            "Row {row} has a number in scientific notation. Download the report again and import it without opening it in Excel."
        ),
        Conflict::Quantity(row) => format!(
            "Row {row} has one certificate but more than one copy. Use a separate row for each graded card."
        ),
        Conflict::Slab(first, second) => format!(
            "Rows {first} and {second} have the same grader and certificate number. Keep one row for this card."
        ),
        Conflict::Listing(first, second) => format!(
            "Rows {first} and {second} share an eBay listing. Keep one row per item and variation, even across storage locations."
        ),
    }
}

pub fn more(count: usize) -> String {
    format!("Additional conflicts not shown: {count}.")
}

fn contradicts(conflicts: &Conflicts) -> Answer {
    let told = &conflicts.told;
    let mut messages: Vec<_> = told.iter().map(|conflict| problem(*conflict)).collect();
    let left = conflicts.total - told.len();
    if left > 0 {
        messages.push(more(left));
    }
    let told: Vec<_> = told.iter().map(|conflict| conflict.json()).collect();
    let error = json!({
        "code": "ebay_import_conflict",
        "message": messages.join("\n"),
        "total": conflicts.total,
        "conflicts": told,
    });
    Answer::new(StatusCode::BAD_REQUEST, json!({ "error": error }))
}

/// `parseCreateBatchRequest`
#[derive(Default)]
struct Sent {
    /// It may be empty, or not sent.
    text: Option<String>,
    rows: Option<Vec<Given>>,
    source: Option<String>,
    mode: Option<String>,
    location: Option<String>,
}

impl Sent {
    fn of_form(form: &Form<'_>) -> Result<Self, Answer> {
        let mut names = HashSet::new();
        if !form
            .names()
            .all(|name| PARTS.contains(&name) && names.insert(name))
        {
            return Err(refused(UNREAD));
        }
        let text = match form.get("file") {
            Some(Entry::File(file)) => {
                let text = file.whole_text().ok_or_else(|| refused(ENCODING))?;
                text.to_owned()
            }
            _ => form.text("csvText").into_owned(),
        };
        let said = |name| Some(form.text(name).into_owned()).filter(|text| !text.is_empty());
        Ok(Self {
            text: Some(text),
            rows: None,
            source: said("sourceKey"),
            mode: said("quantityMode"),
            location: said("defaultStorageLocationId"),
        })
    }

    /// None for a body that says anything else, or one thing twice.
    fn of_json(body: &[u8]) -> Option<Self> {
        let body = String::from_utf8_lossy(body);
        let body = body.strip_prefix('\u{feff}').unwrap_or(&body);
        // A list could be read as the fields in their order.
        let body: Fields = body
            .trim_start()
            .starts_with('{')
            .then(|| serde_json::from_str(body).ok())??;
        Some(Self {
            text: body.csv_text,
            rows: body.parsed_rows,
            source: body.source_key,
            mode: body.quantity_mode,
            location: body.default_storage_location_id,
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Fields {
    csv_text: Option<String>,
    source_key: Option<String>,
    quantity_mode: Option<String>,
    default_storage_location_id: Option<String>,
    #[serde(rename = "sourceFilename")]
    _source_filename: Option<String>,
    #[serde(default, deserialize_with = "lines")]
    parsed_rows: Option<Vec<Given>>,
}

/// Rows, which may be left out and not be null.
fn lines<'de, D: Deserializer<'de>>(from: D) -> Result<Option<Vec<Given>>, D::Error> {
    let lines = Vec::<Line>::deserialize(from)?.into_iter();
    Ok(Some(lines.map(|Line(row)| row).collect()))
}

struct Line(Given);

impl<'de> Deserialize<'de> for Line {
    fn deserialize<D: Deserializer<'de>>(from: D) -> Result<Self, D::Error> {
        from.deserialize_map(LineVisitor)
    }
}

struct LineVisitor;

impl<'de> de::Visitor<'de> for LineVisitor {
    type Value = Line;

    fn expecting(&self, to: &mut fmt::Formatter) -> fmt::Result {
        to.write_str("a row")
    }

    fn visit_map<A: de::MapAccess<'de>>(self, mut from: A) -> Result<Line, A::Error> {
        use de::Error as _;
        let (mut number, mut columns) = (None, None);
        while let Some(name) = from.next_key::<Cow<'_, str>>()? {
            match &*name {
                "rowNumber" if number.is_none() => number = Some(from.next_value::<f64>()?),
                "values" if columns.is_none() => columns = Some(from.next_value::<Columns>()?),
                _ => return Err(A::Error::custom("it is no part of a row")),
            }
        }
        let (Some(number), Some(Columns(columns))) = (number, columns) else {
            return Err(A::Error::custom("a part of the row is missing"));
        };
        let number = whole(number).ok_or_else(|| A::Error::custom("it is no number of a row"))?;
        Ok(Line(Given { number, columns }))
    }
}

/// `Number.isSafeInteger`, of a number that counts.
pub fn whole(number: f64) -> Option<i64> {
    const MOST: f64 = 9_007_199_254_740_991.0;
    #[expect(clippy::cast_possible_truncation, reason = "it is whole and in range")]
    ((1.0..=MOST).contains(&number) && number.fract() == 0.0).then_some(number as i64)
}

struct Columns(Vec<(String, String)>);

impl<'de> Deserialize<'de> for Columns {
    fn deserialize<D: Deserializer<'de>>(from: D) -> Result<Self, D::Error> {
        from.deserialize_map(ColumnsVisitor)
    }
}

struct ColumnsVisitor;

impl<'de> de::Visitor<'de> for ColumnsVisitor {
    type Value = Columns;

    fn expecting(&self, to: &mut fmt::Formatter) -> fmt::Result {
        to.write_str("the texts of a row")
    }

    fn visit_map<A: de::MapAccess<'de>>(self, mut from: A) -> Result<Columns, A::Error> {
        let mut columns = Vec::new();
        while let Some(column) = from.next_entry::<String, String>()? {
            columns.push(column);
        }
        let names: HashSet<_> = columns.iter().map(|(name, _)| name).collect();
        if names.len() < columns.len() {
            return Err(de::Error::custom("a column is named twice"));
        }
        Ok(Columns(columns))
    }
}

async fn make(work: &mut Work<'_>, step: &Step<'_>, made: &Arc<Snapshot>) -> Result<Value, Stop> {
    if let Some(job) = work.accept(step).await? {
        return Ok(receipt(&job));
    }
    let context = work.context().clone();
    let session = work.session();
    let input = keep(session, made).await?;
    let batch = open(session, made).await?;
    let header = &made.header;
    let payload = json!({
        "batchId": batch,
        "accountId": header.account,
        "create": {
            "inputId": input,
            "batchId": batch,
            "snapshotVersion": 1,
            "snapshotHash": header.hash,
            "rowCount": header.rows,
        },
    });
    let progress = json!({
        "phase": "queued",
        "completed": 0,
        "total": header.rows,
        "currentRowId": null,
        "message": QUEUED,
    });
    let id = create_id("job");
    let job = Job {
        id: &id,
        kind: KIND,
        payload: &payload,
        progress: &progress,
    };
    let job = jobs::add(session, &context, job).await?;
    let mut numbers = made.numbers().peekable();
    while numbers.peek().is_some() {
        let units = units(numbers.by_ref().take(UNITS));
        jobs::share(session, &id, &units).await?;
    }
    work.complete(step, &job).await?;
    Ok(receipt(&job))
}

/// What the seller is told of a job, and of which batch it is.
fn receipt(job: &Value) -> Value {
    let mut told = snapshot(job);
    told["receiptVersion"] = 1.into();
    told["batchId"] = job["payload"]["batchId"].clone();
    told
}

/// Each row is a piece of work.
fn units(numbers: impl Iterator<Item = i64>) -> Value {
    let units = numbers.map(|number| {
        json!({
            "unit_id": number.to_string(),
            "unit_kind": KIND,
            "payload": { "rowNumber": number },
        })
    });
    units.collect()
}

/// `stageInventoryImportSnapshot`: keeps the rows with what proves that they are those of the file.
async fn keep(session: &mut Session, made: &Arc<Snapshot>) -> Result<String, Stop> {
    let header = &made.header;
    let id = create_id("job_input");
    let count = i32::try_from(header.rows).map_err(|_| rows::unread())?;
    let mode = header.mode.as_str();
    let binds = [
        bind(&id),
        bind(&header.account),
        bind(&header.hash),
        (&count as _, Type::INT4),
        bind(&header.source),
        (&header.adapter as _, Type::INT4),
        bind(&mode),
        bind(&header.location),
    ];
    session.execute(KEEP, &binds).await?;
    // One page is made while the one before it is stored.
    let (give, pages) = mpsc::channel(1);
    let rows = made.clone();
    let making = apart(move || rows.pages(|page| give.blocking_send(page).is_ok()));
    let storing = async {
        // Dropped with this, so a page that cannot be stored is the last one made.
        let (mut pages, mut stored) = (pages, 0);
        while let Some(page) = pages.recv().await {
            let binds = [bind(&id), bind(&page)];
            stored += session.execute(KEEP_ROWS, &binds).await?;
        }
        Ok::<_, Stop>(stored)
    };
    let (made, stored) = tokio::join!(making, storing);
    made?;
    if stored? != u64::from(count.unsigned_abs()) {
        return Err(Failed("not every row of an import was stored".into()).into());
    }
    Ok(id)
}

/// `ensureCreateBatchHeader`
async fn open(session: &mut Session, made: &Snapshot) -> Result<String, Stop> {
    let header = &made.header;
    let id = create_id("imb");
    let mode = header.mode.as_str();
    let binds = [
        bind(&id),
        bind(&header.account),
        bind(&header.source),
        (&header.adapter as _, Type::INT4),
        bind(&mode),
        bind(&header.location),
    ];
    session.execute(OPEN, &binds).await?;
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_inventory_import_batch_jobs_runner::csv::Quote;

    fn read(
        content_type: &str,
        body: &[u8],
        is_named: bool,
        account: &str,
    ) -> Result<Snapshot, Answer> {
        let mut asked = Asked::read(content_type, body)?;
        asked.sent.account = account.into();
        asked.prepare(is_named)
    }

    const FORM: &str = "multipart/form-data; boundary=x-1";
    const CSV: &str = "sellerSku,totalQuantity\nA,1\nB,2";

    fn message(refused: &Answer) -> &str {
        assert_eq!(refused.status, StatusCode::BAD_REQUEST);
        assert_eq!(refused.body["error"]["code"], "validation_failed");
        refused.body["error"]["message"].as_str().unwrap()
    }

    fn of_json(body: &Value) -> Result<Snapshot, Answer> {
        read(
            "application/json",
            body.to_string().as_bytes(),
            true,
            "acc_1",
        )
    }

    fn form(parts: &[(&str, &[u8])]) -> Vec<u8> {
        let mut body = Vec::new();
        for (said, bytes) in parts {
            let head = format!("--x-1\r\nContent-Disposition: form-data; {said}\r\n\r\n");
            body.extend_from_slice(head.as_bytes());
            body.extend_from_slice(bytes);
            body.extend_from_slice(b"\r\n");
        }
        body.extend_from_slice(b"--x-1--\r\n");
        body
    }

    #[test]
    fn a_file_is_the_same_however_it_is_sent() {
        let one = of_json(&json!({ "csvText": CSV })).unwrap();
        let rows = json!([
            { "rowNumber": 2, "values": { "sellerSku": "A", "totalQuantity": "1" } },
            { "values": { "totalQuantity": "2", "sellerSku": "B" }, "rowNumber": 3.0 },
        ]);
        for body in [
            json!({ "csvText": format!("\u{feff}{CSV}\r\n"), "sourceKey": "", "sourceFilename": "a.csv" }),
            json!({ "csvText": null, "sourceKey": null, "quantityMode": null, "defaultStorageLocationId": " ", "parsedRows": rows }),
            // Rows count before a text.
            json!({ "csvText": "", "parsedRows": rows, "quantityMode": "add" }),
        ] {
            assert_eq!(of_json(&body).as_ref(), Ok(&one), "{body}");
        }
        let bytes = format!("\u{feff}{CSV}");
        for parts in [
            &[("name=csvText", CSV.as_bytes())][..],
            &[
                ("name=csvText", b"x"),
                ("name=sourceKey", b""),
                ("name=quantityMode", b""),
                ("name=file; filename=a.csv", bytes.as_bytes()),
            ],
        ] {
            assert_eq!(read(FORM, &form(parts), true, "acc_1").as_ref(), Ok(&one));
        }
    }

    #[test]
    fn where_stock_goes_and_how_it_counts_can_be_said() {
        let said = [
            ("name=csvText", CSV.as_bytes()),
            ("name=quantityMode", b"replace"),
            ("name=defaultStorageLocationId", b" loc_1 "),
        ];
        let made = read(FORM, &form(&said), true, "acc_1").unwrap();
        assert_eq!(made.header.mode.as_str(), "replace");
        assert_eq!(made.header.location.as_deref(), Some("loc_1"));
        assert_eq!(
            made.rows().next().unwrap().value("storageLocationId"),
            Some("loc_1")
        );
    }

    #[test]
    fn a_request_that_cannot_be_read_is_told_so() {
        for body in [
            "",
            "{",
            "null",
            "[]",
            r#"["sellerSku\nA"]"#,
            r#"{"csvText":5}"#,
            r#"{"csvText":"a\n1","csvText":"a\n1"}"#,
            r#"{"csvText":"a\n1","file":"a"}"#,
            r#"{"csvText":"a\n1","parsedRows":null}"#,
            r#"{"parsedRows":{}}"#,
            r#"{"parsedRows":[null]}"#,
            r#"{"parsedRows":[[2,{}]]}"#,
            r#"{"parsedRows":[{"rowNumber":2}]}"#,
            r#"{"parsedRows":[{"values":{}}]}"#,
            r#"{"parsedRows":[{"rowNumber":"2","values":{}}]}"#,
            r#"{"parsedRows":[{"rowNumber":2.5,"values":{}}]}"#,
            r#"{"parsedRows":[{"rowNumber":0,"values":{}}]}"#,
            r#"{"parsedRows":[{"rowNumber":2,"values":{},"x":1}]}"#,
            r#"{"parsedRows":[{"rowNumber":2,"values":{"a":1}}]}"#,
            r#"{"parsedRows":[{"rowNumber":2,"values":{"a":"1","a":"2"}}]}"#,
            r#"{"parsedRows":[]}"#,
            "{}",
        ] {
            let refused = read("application/json", body.as_bytes(), true, "acc_1");
            assert_eq!(message(&refused.unwrap_err()), UNREAD, "{body}");
        }
        for parts in [
            &[("name=csvText", CSV.as_bytes()), ("name=csvText", b"")][..],
            &[("name=csvText", CSV.as_bytes()), ("name=other", b"")],
            &[("name=csvText; filename=a.csv", CSV.as_bytes())],
        ] {
            let refused = read(FORM, &form(parts), true, "acc_1").unwrap_err();
            assert!([UNREAD, EMPTY].contains(&message(&refused)));
        }
        let refused = read("multipart/form-data", b"", true, "acc_1").unwrap_err();
        assert_eq!(message(&refused), UNREAD);
    }

    #[test]
    fn a_seller_is_told_what_is_wrong_with_a_file() {
        let bad = [("name=file; filename=a.csv", &b"a\n\xe9"[..])];
        let refused = read(FORM, &form(&bad), true, "acc_1").unwrap_err();
        assert_eq!(message(&refused), ENCODING);
        for (body, told) in [
            (
                json!({ "csvText": "a,b\n1,\"2" }),
                &*unread(Unread::Quotes(2, Quote::Open)),
            ),
            (json!({ "csvText": "a\n\n" }), EMPTY),
            (json!({ "csvText": "", "quantityMode": "other" }), EMPTY),
            (json!({ "csvText": CSV, "quantityMode": "" }), UNREAD),
            (json!({ "csvText": "", "sourceKey": "other" }), UNREAD),
            (json!({ "csvText": "", "parsedRows": [] }), UNREAD),
        ] {
            assert_eq!(message(&of_json(&body).unwrap_err()), told, "{body}");
        }
        for (text, told) in [("", EMPTY), (CSV, UNREAD), ("a,b\n1", UNREAD)] {
            let body = json!({ "csvText": text }).to_string();
            let unnamed = read("application/json", body.as_bytes(), false, "acc_1");
            assert_eq!(message(&unnamed.unwrap_err()), told, "{text:?}");
        }
    }

    #[test]
    fn rows_of_ebay_that_contradict_each_other_are_listed() {
        let text = "Item number,Title\n".to_owned() + &"101,x\n".repeat(23);
        let body = json!({ "csvText": text, "sourceKey": "ebay-csv" });
        let refused = of_json(&body).unwrap_err();
        assert_eq!(refused.status, StatusCode::BAD_REQUEST);
        let error = &refused.body["error"];
        assert_eq!(error["code"], "ebay_import_conflict");
        assert_eq!(error["total"], 22);
        assert_eq!(error["conflicts"].as_array().unwrap().len(), 20);
        let first = json!({ "kind": "listing", "first": 2, "second": 3 });
        assert_eq!(js::stringify(&error["conflicts"][0]), js::stringify(&first));
        let lines: Vec<_> = error["message"].as_str().unwrap().lines().collect();
        assert_eq!(lines.len(), 21);
        assert_eq!(lines[0], problem(Conflict::Listing(2, 3)));
        assert_eq!(lines[20], more(2));
    }

    #[test]
    fn a_receipt_names_the_batch_beside_the_job() {
        let told = receipt(&json!({ "jobId": "job_1", "payload": { "batchId": "imb_1" } }));
        let end = r#","updatedAt":null,"receiptVersion":1,"batchId":"imb_1"}"#;
        assert!(js::stringify(&told).ends_with(end));
        let unit = json!([{ "unit_id": "7", "unit_kind": KIND, "payload": { "rowNumber": 7 } }]);
        assert_eq!(units([7].into_iter()), unit);
    }
}

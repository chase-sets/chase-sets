//! Provider-free stdio fixture. The parent owns any disposable database reads.

use std::{
    future::Future,
    io::{self, BufRead, BufReader, Read, Write},
    pin::pin,
    process::ExitCode,
    sync::Mutex,
    task::{Context, Poll, Waker},
};

use chase_sets_discovery_item_page::{ItemPageRead, ItemPageSelect, reply::read_public_item_page};
use icu_collator::{Collator, options::CollatorOptions};
use icu_locale_core::locale;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Map, Value, json};

const MAX_RECORD_BYTES: u64 = 2 * 1024 * 1024;

fn invalid_fixture() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "invalid public item-detail fixture",
    )
}

struct FixtureIo<R, W> {
    input: R,
    output: W,
}

impl<R: BufRead, W: Write> FixtureIo<R, W> {
    fn receive<T: DeserializeOwned>(&mut self) -> io::Result<T> {
        let mut line = Vec::new();
        self.input
            .by_ref()
            .take(MAX_RECORD_BYTES + 1)
            .read_until(b'\n', &mut line)?;
        if line.len() as u64 > MAX_RECORD_BYTES || line.last() != Some(&b'\n') {
            return Err(invalid_fixture());
        }
        serde_json::from_slice(&line).map_err(|_| invalid_fixture())
    }

    fn send(&mut self, value: &impl Serialize) -> io::Result<()> {
        // Check the complete frame before writing any part of it.
        let record = serde_json::to_vec(value).map_err(|_| invalid_fixture())?;
        if record.len() as u64 >= MAX_RECORD_BYTES {
            return Err(invalid_fixture());
        }
        self.output.write_all(&record)?;
        self.output.write_all(b"\n")?;
        self.output.flush()
    }
}

struct FixtureRead<'a, R, W>(&'a Mutex<FixtureIo<R, W>>);

impl<R: BufRead + Send, W: Write + Send> ItemPageRead for FixtureRead<'_, R, W> {
    type Error = io::Error;

    async fn rows(&self, statement: ItemPageSelect<'_>) -> io::Result<Vec<Value>> {
        let mut pipe = self.0.lock().map_err(|_| invalid_fixture())?;
        pipe.send(&json!({
            "kind": "query",
            "sql": statement.sql(),
            "params": statement.params(),
        }))?;
        let rows: Vec<Map<String, Value>> = pipe.receive()?;
        Ok(rows.into_iter().map(Value::Object).collect())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    item_reference: String,
}

#[derive(Serialize)]
struct ResultFrame {
    kind: &'static str,
    status: u16,
    body: Value,
}

fn run<R: BufRead + Send, W: Write + Send>(input: R, output: W) -> io::Result<()> {
    let pipe = Mutex::new(FixtureIo { input, output });
    let request: Request = pipe.lock().map_err(|_| invalid_fixture())?.receive()?;
    // Match the candidate locale used by seller-overlay. This is not a
    // claim that its ICU data matches the deployed Node runtime.
    let collation = Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
        .map_err(|_| invalid_fixture())?;
    let read = FixtureRead(&pipe);
    let mut future = pin!(read_public_item_page(
        &read,
        &request.item_reference,
        |left, right| collation.compare(left, right),
    ));
    // The pipe is synchronous; the future has no yielding I/O or external executor.
    let Poll::Ready(result) = future
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    else {
        return Err(invalid_fixture());
    };
    let response = result.map_err(|_| invalid_fixture())?;
    pipe.lock()
        .map_err(|_| invalid_fixture())?
        .send(&ResultFrame {
            kind: "result",
            status: response.status(),
            body: response
                .into_json(str::to_owned)
                .map_err(|_| invalid_fixture())?,
        })
}

fn main() -> ExitCode {
    match run(BufReader::new(io::stdin()), io::stdout()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => {
            eprintln!("public item-detail parity fixture refused");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PAGE: &str = include_str!("../src/item_page.sql");

    fn exchange(records: &[Value]) -> (io::Result<()>, Vec<Value>) {
        let mut bytes = Vec::new();
        for record in records {
            serde_json::to_writer(&mut bytes, record).unwrap();
            bytes.push(b'\n');
        }
        let mut output = Vec::new();
        let result = run(bytes.as_slice(), &mut output);
        let replies = output
            .as_slice()
            .lines()
            .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
            .collect();
        (result, replies)
    }

    fn query(sql: &str, key: &str) -> Value {
        json!({"kind": "query", "sql": sql, "params": [key]})
    }

    #[test]
    fn missing_item_stops_after_one_bound_select() {
        let (result, frames) = exchange(&[json!({"itemReference": "missing'--"}), json!([])]);
        result.unwrap();
        assert_eq!(
            frames,
            [
                query(PAGE, "missing'--"),
                json!({
                    "kind": "result",
                    "status": 404,
                    "body": {
                        "error": {
                            "code": "not_found",
                            "message": "discovery.features.itemDetail.api.route.item.not.found"
                        }
                    }
                })
            ]
        );
    }

    #[test]
    fn binds_follow_up_selects_to_canonical_id_and_runs_wire_shaping() {
        let base = json!({
            "catalog_item_id": "cat_item",
            "slug": "canonical",
            "language_code": "en",
            "title_i18n": {},
            "title": "Test item",
            "subtitle_i18n": null,
            "subtitle": null,
            "display_badges": [],
            "description_i18n": {},
            "description": "",
            "blueprint_id": null,
            "blueprint": null,
            "status": "published",
            "field_values": [],
            "categories": [{"categoryId": "cat_games"}, {"categoryId": "cat_games"}],
            "tags": ["new"],
            "image_urls": [],
            "product_asset_sets": [],
            "image_fallback": null,
            "product_schema": {},
            "updated_at": "2026-12-03 12:00:00+00"
        });
        let selects = [
            include_str!("../src/sql/market_summary.sql"),
            include_str!("../src/sql/listing_window.sql"),
            include_str!("../src/sql/offer_window.sql"),
            include_str!("../src/sql/product_listings.sql"),
            include_str!("../src/sql/product_offers.sql"),
            include_str!("../src/sql/contents.sql"),
            include_str!("../src/sql/included_in.sql"),
        ];
        let mut input = vec![json!({"itemReference": "old-slug"}), json!([base])];
        input.extend(selects.iter().map(|_| json!([])));
        let (result, frames) = exchange(&input);
        result.unwrap();
        assert_eq!(frames.len(), 9);
        assert_eq!(frames[0], query(PAGE, "old-slug"));
        for (frame, sql) in frames[1..8].iter().zip(selects) {
            assert_eq!(frame, &query(sql, "cat_item"));
        }
        assert_eq!(frames[8]["kind"], "result");
        assert_eq!(frames[8]["status"], 200);
        let item = &frames[8]["body"];
        assert_eq!(item["slug"], "canonical");
        assert_eq!(item["contents"], json!([]));
        assert_eq!(item["included_in"], json!([]));
        assert_eq!(
            item["categories"],
            json!([{"categoryId": "cat_games", "slug": "cat_games", "name": "cat_games"}])
        );
    }

    #[test]
    fn refuses_caller_supplied_sql_and_non_row_records() {
        let (result, frames) = exchange(&[json!({"itemReference": "item", "sql": "SELECT 1"})]);
        assert!(result.is_err());
        assert!(frames.is_empty());
        let (result, frames) = exchange(&[json!({"itemReference": "item"}), json!([false])]);
        assert!(result.is_err());
        assert_eq!(frames, [query(PAGE, "item")]);
    }

    #[test]
    fn refuses_oversized_and_unterminated_frames() {
        let mut bytes = vec![b' '; MAX_RECORD_BYTES as usize];
        bytes.push(b'\n');
        let mut output = Vec::new();
        assert!(run(bytes.as_slice(), &mut output).is_err());
        assert!(run(b"{\"itemReference\":\"item\"}".as_slice(), &mut output).is_err());
        assert!(output.is_empty());
    }
}

//! Disposable parity fixture transport. Only the parent fixture can execute SQL.

use std::{
    cell::RefCell,
    future::Future,
    io::{self, BufRead, Read, Write},
    pin::pin,
    process::ExitCode,
    task::{Context, Poll, Waker},
};

use discovery_seller_overlay::{
    OverlayRequest, ResolvedOverlayActor,
    collation::EnglishOfferCollation,
    projection::{BoundSelect, SellerOverlayProjection, SellerOverlaySelects},
    seller_overlay,
};
use serde_json::{Map, Value, json};

const MAX_LINE_BYTES: u64 = 256 * 1024;

fn invalid_fixture() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid seller-overlay fixture")
}

struct FixtureIo<R, W> {
    input: R,
    output: W,
}

impl<R: BufRead, W: Write> FixtureIo<R, W> {
    fn receive(&mut self) -> io::Result<Value> {
        let mut line = Vec::new();
        self.input
            .by_ref()
            .take(MAX_LINE_BYTES + 1)
            .read_until(b'\n', &mut line)?;
        if line.len() as u64 > MAX_LINE_BYTES || line.last() != Some(&b'\n') {
            return Err(invalid_fixture());
        }
        serde_json::from_slice(&line).map_err(|_| invalid_fixture())
    }

    fn send(&mut self, value: &Value) -> io::Result<()> {
        serde_json::to_writer(&mut self.output, value).map_err(|_| invalid_fixture())?;
        self.output.write_all(b"\n")?;
        self.output.flush()
    }
}

struct FixtureSelects<'a, R, W> {
    pipe: &'a RefCell<&'a mut FixtureIo<R, W>>,
    bindings: &'a [Value],
    step: &'a std::cell::Cell<usize>,
}

impl<R: BufRead, W: Write> SellerOverlaySelects for FixtureSelects<'_, R, W> {
    type Error = io::Error;

    async fn rows<const N: usize>(
        &self,
        statement: BoundSelect<'_, N>,
    ) -> io::Result<Vec<Map<String, Value>>> {
        let step = self.step.get();
        if self.bindings.get(step) != Some(&json!(statement.params().as_slice())) {
            return Err(invalid_fixture());
        }
        self.step.set(step + 1);
        let mut pipe = self.pipe.borrow_mut();
        pipe.send(&json!({"kind": "query", "sql": statement.sql(), "step": step}))?;
        serde_json::from_value(pipe.receive()?).map_err(|_| invalid_fixture())
    }
}

fn nullable_string(value: Option<&Value>) -> io::Result<Option<&str>> {
    match value {
        Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value)),
        _ => Err(invalid_fixture()),
    }
}

fn execute<R: BufRead, W: Write>(pipe: &mut FixtureIo<R, W>, frame: &Value) -> io::Result<Value> {
    let request = frame;
    let bindings = frame["bindings"].as_array().ok_or_else(invalid_fixture)?;
    let step = std::cell::Cell::new(0);
    let permissions = match request.get("actor") {
        Some(Value::Null) => None,
        Some(Value::Object(actor)) => Some(
            actor
                .get("permissions")
                .and_then(Value::as_array)
                .ok_or_else(invalid_fixture)?
                .iter()
                .map(|permission| permission.as_str().ok_or_else(invalid_fixture))
                .collect::<io::Result<Vec<_>>>()?,
        ),
        _ => return Err(invalid_fixture()),
    };
    let actor = permissions
        .as_deref()
        .map(|permissions| {
            let account_id = request["actor"]["accountId"]
                .as_str()
                .ok_or_else(invalid_fixture)?;
            Ok::<_, io::Error>(ResolvedOverlayActor {
                account_id,
                permissions,
            })
        })
        .transpose()?;
    let request = OverlayRequest {
        item_reference: request["itemReference"]
            .as_str()
            .ok_or_else(invalid_fixture)?,
        selected_listing_id: nullable_string(request.get("selectedListingId"))?,
    };

    let pipe = RefCell::new(pipe);
    let collation = EnglishOfferCollation::try_new().map_err(|_| invalid_fixture())?;
    let projection = SellerOverlayProjection::new(
        FixtureSelects {
            pipe: &pipe,
            bindings,
            step: &step,
        },
        collation,
    );
    let mut future = pin!(seller_overlay(&projection, actor, request));
    // The fixture's pipe reads and writes are synchronous; no executor or DB client is needed.
    let Poll::Ready(reply) = future
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    else {
        return Err(invalid_fixture());
    };
    let reply = reply.map_err(|_| invalid_fixture())?;
    let status = reply.status();
    if step.get() != bindings.len() {
        return Err(invalid_fixture());
    }
    Ok(json!({
        "kind": "result",
        "status": status,
        "body": reply.into_json(str::to_owned)
    }))
}

fn run<R: BufRead, W: Write>(input: R, output: W) -> io::Result<()> {
    let mut pipe = FixtureIo { input, output };
    let frame = pipe.receive()?;
    if execute(&mut pipe, &frame)? != frame["expected"] {
        return Err(invalid_fixture());
    }
    pipe.send(&json!({"kind":"matched"}))
}

fn main() -> ExitCode {
    match run(io::stdin().lock(), io::stdout().lock()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => {
            eprintln!("seller-overlay parity fixture refused");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exchange(records: &[Value]) -> (io::Result<()>, Vec<Value>) {
        let mut input = Vec::new();
        for record in records {
            serde_json::to_writer(&mut input, record).unwrap();
            input.push(b'\n');
        }
        let mut output = Vec::new();
        let mut pipe = FixtureIo {
            input: input.as_slice(),
            output: &mut output,
        };
        let frame = pipe.receive().unwrap();
        let result = execute(&mut pipe, &frame);
        let mut replies: Vec<Value> = output
            .as_slice()
            .lines()
            .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
            .collect();
        (result.map(|body| replies.push(body)), replies)
    }

    fn query(sql: &str, step: usize) -> Value {
        json!({"kind": "query", "sql": sql, "step": step})
    }

    #[test]
    fn combines_fixed_authorized_reads_and_real_collation_in_one_exchange() {
        let fixture: Value =
            serde_json::from_str(include_str!("../offer-matches-fixture.json")).unwrap();
        let offers = fixture["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| {
                json!({
                    "offer_id": row[0], "can_fulfill": row[1], "price_currency_code": row[2],
                    "price_amount": row[3], "quantity_requested": row[4], "created_at": row[5],
                    "rank_created_at_ms": row[6]
                })
            })
            .collect::<Vec<_>>();
        let (result, mut replies) = exchange(&[
            json!({
                "actor": {"accountId": "acct_actor", "permissions": ["listings.view", "offers.view"]},
                "itemReference": "old-slug",
                "selectedListingId": "lst_chosen",
                "bindings": [["old-slug"], ["acct_actor","itm_canonical"], ["acct_actor","itm_canonical"], ["acct_actor"], ["lst_chosen","acct_actor","itm_canonical"]],
                "sql": "this is not an input to query selection"
            }),
            json!([{"catalog_item_id": "itm_canonical"}]),
            json!(offers),
            json!([{"item_id": "inv_private"}]),
            json!([{"exists": true}]),
            json!([{"listing_id": "lst_chosen"}]),
        ]);
        result.unwrap();
        let reply = replies.pop().unwrap();
        assert_eq!(
            replies,
            [
                query(include_str!("../src/sql/item_reference.sql"), 0),
                query(include_str!("../src/sql/account_offer_matches.sql"), 1),
                query(include_str!("../src/sql/seller_inventory.sql"), 2),
                query(include_str!("../src/sql/listing_stock_exists.sql"), 3),
                query(include_str!("../src/sql/selected_listing.sql"), 4),
            ]
        );
        assert_eq!(reply["kind"], "result");
        assert_eq!(reply["status"], 200);
        let body = &reply["body"];
        let matches = body["accountOfferMatches"].as_array().unwrap();
        assert_eq!(
            json!(
                matches
                    .iter()
                    .map(|row| &row["offer_id"])
                    .collect::<Vec<_>>()
            ),
            fixture["expected"]
        );
        assert!(
            matches
                .iter()
                .all(|row| row.get("rank_created_at_ms").is_none())
        );
        assert_eq!(body["sellerInventoryItems"], json!([]));
        assert_eq!(body["hasListingStockLocation"], false);
        assert!(body["selectedSellerListing"].is_null());
    }

    #[test]
    fn guest_gets_no_sql_and_malformed_rows_get_no_result() {
        let (result, replies) = exchange(&[json!({
            "actor": null, "itemReference": "old-slug", "selectedListingId": "lst_forged", "bindings": []
        })]);
        result.unwrap();
        assert_eq!(
            replies,
            [json!({
                "kind": "result", "status": 401,
                "body": {"error": {
                    "code": "unauthenticated",
                    "message": "discovery.features.itemDetail.api.route.auth.required"
                }}
            })]
        );
        let (result, replies) = exchange(&[
            json!({
                "actor": {"accountId": "acct_actor", "permissions": []},
                "itemReference": "old-slug", "selectedListingId": null, "bindings": [["old-slug"]]
            }),
            json!([false]),
        ]);
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::InvalidData);
        assert_eq!(
            replies,
            [query(include_str!("../src/sql/item_reference.sql"), 0)]
        );
    }

    #[test]
    fn wrong_account_bind_refuses_before_offer_query() {
        let (result, replies) = exchange(&[
            json!({"actor":{"accountId":"a","permissions":["offers.view","listings.view"]},
                "itemReference":"x","selectedListingId":null,"bindings":[["x"],["b","item"]]}),
            json!([{"catalog_item_id":"item"}]),
        ]);
        assert!(result.is_err());
        assert_eq!(
            replies,
            [query(include_str!("../src/sql/item_reference.sql"), 0)]
        );
    }

    #[test]
    fn missing_newline_and_overlong_input_are_refused_before_output() {
        let mut long_line = vec![b' '; MAX_LINE_BYTES as usize];
        long_line.push(b'\n');
        for input in [b"{}".as_slice(), long_line.as_slice()] {
            let mut output = Vec::new();
            assert_eq!(
                run(input, &mut output).unwrap_err().kind(),
                io::ErrorKind::InvalidData
            );
            assert!(output.is_empty());
        }
    }
}

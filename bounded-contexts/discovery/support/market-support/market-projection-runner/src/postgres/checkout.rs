//! Checkout's sell-list facts into `discovery_item_detail_sell_list_lines`.
use super::bind::{Bind, execute, field};
use crate::{CHECKOUT, CHECKOUT_ORDER};
use chase_sets_projection_runner::{
    Fact, Replay, js,
    postgres::{Error, Handler, Projection},
};
use serde_json::Value;

const SELL_LIST_STREAM_PREFIX: &str = "checkout.sell-list-";

const LINE_ADDED_BY_OFFER: &str = "INSERT INTO discovery_item_detail_sell_list_lines (
           seller_account_id,
           line_id,
           line_type,
           offer_id,
           catalog_catalog_item_id,
           product_id,
           quantity,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (seller_account_id, offer_id) WHERE offer_id IS NOT NULL DO UPDATE
         SET line_id = EXCLUDED.line_id,
             line_type = EXCLUDED.line_type,
             offer_id = EXCLUDED.offer_id,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             quantity = EXCLUDED.quantity,
             updated_at = EXCLUDED.updated_at";

const LINE_ADDED_BY_LINE: &str = "INSERT INTO discovery_item_detail_sell_list_lines (
           seller_account_id,
           line_id,
           line_type,
           offer_id,
           catalog_catalog_item_id,
           product_id,
           quantity,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (seller_account_id, line_id) DO UPDATE
         SET line_id = EXCLUDED.line_id,
             line_type = EXCLUDED.line_type,
             offer_id = EXCLUDED.offer_id,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             quantity = EXCLUDED.quantity,
             updated_at = EXCLUDED.updated_at";

const SELLER_QUANTITY: &str = "UPDATE discovery_item_detail_sell_list_lines
           SET quantity = $3,
               updated_at = $4
           WHERE seller_account_id = $1
             AND line_id = $2";

const LINE_QUANTITY: &str = "UPDATE discovery_item_detail_sell_list_lines
         SET quantity = $2,
             updated_at = $3
         WHERE line_id = $1";

const SELLER_REMOVE: &str = "DELETE FROM discovery_item_detail_sell_list_lines
           WHERE seller_account_id = $1
             AND line_id = $2";

const LINE_REMOVE: &str = "DELETE FROM discovery_item_detail_sell_list_lines
         WHERE line_id = $1";

const COMPLETED: &str = "DELETE FROM discovery_item_detail_sell_list_lines
           WHERE seller_account_id = $1
             AND line_id = ANY($2::text[])";

const REMAINING: &str = "UPDATE discovery_item_detail_sell_list_lines
           SET quantity = $3,
               updated_at = $4
           WHERE seller_account_id = $1
             AND line_id = $2";

pub struct Checkout;

impl Projection for Checkout {
    const REPLAY: Replay = CHECKOUT;
    const ORDER: u32 = CHECKOUT_ORDER;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let data = &row.payload;
        let recorded = || Bind::text(&row.recorded_at);
        match row.kind.as_str() {
            "checkout.sell-list.line-added" => {
                let offer = field(data, "offerId")?;
                let sql = if truthy(offer) {
                    LINE_ADDED_BY_OFFER
                } else {
                    LINE_ADDED_BY_LINE
                };
                let line_type =
                    if field(data, "lineType")?.and_then(Value::as_str) == Some("selected-offer") {
                        "selected-offer"
                    } else {
                        "product"
                    };
                let binds = [
                    Bind::value(field(data, "sellerAccountId")?)?,
                    Bind::value(field(data, "lineId")?)?,
                    Bind::text(line_type),
                    Bind::value(offer)?,
                    Bind::value(field(data, "catalogItemId")?)?,
                    Bind::value(field(data, "productId")?)?,
                    Bind::value(field(data, "quantity")?)?,
                    recorded(),
                ];
                execute(handler, sql, &binds).await.map(drop)
            }
            "checkout.sell-list.line-quantity-set" => {
                let line = Bind::value(field(data, "lineId")?)?;
                let quantity = Bind::value(field(data, "quantity")?)?;
                match seller(row)? {
                    Some(seller) => {
                        let binds = [Bind::text(seller), line, quantity, recorded()];
                        execute(handler, SELLER_QUANTITY, &binds).await.map(drop)
                    }
                    None => execute(handler, LINE_QUANTITY, &[line, quantity, recorded()])
                        .await
                        .map(drop),
                }
            }
            "checkout.sell-list.line-removed" => {
                let line = Bind::value(field(data, "lineId")?)?;
                match seller(row)? {
                    Some(seller) => execute(handler, SELLER_REMOVE, &[Bind::text(seller), line])
                        .await
                        .map(drop),
                    None => execute(handler, LINE_REMOVE, &[line]).await.map(drop),
                }
            }
            "checkout.sell-list.checkout-confirmed" => {
                let seller = field(data, "sellerAccountId")?;
                if let Some(Value::Array(lines)) = field(data, "completedLineIds")?
                    && !lines.is_empty()
                {
                    let lines = Value::Array(lines.clone());
                    let binds = [Bind::value(seller)?, Bind::value(Some(&lines))?];
                    execute(handler, COMPLETED, &binds).await?;
                }
                // `for (const entry of remainingLineQuantities)`: a string
                // iterates its characters (not ported: stall); anything else
                // but an array throws a TypeError.
                let entries = match field(data, "remainingLineQuantities")? {
                    Some(Value::Array(entries)) => entries,
                    Some(Value::String(_)) => return Err(Error::State),
                    _ => return Err(Error::Handler),
                };
                for entry in entries {
                    let binds = [
                        Bind::value(seller)?,
                        Bind::value(field(entry, "lineId")?)?,
                        Bind::value(field(entry, "quantity")?)?,
                        recorded(),
                    ];
                    execute(handler, REMAINING, &binds).await?;
                }
                Ok(())
            }
            _ => Err(Error::State),
        }
    }
}

/// JavaScript truthiness of a payload value.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// `resolveSellListSellerAccountId`, kept only when truthy: a payload seller
/// whose trim is non-empty, else the stream's suffix.
fn seller(row: &Fact) -> Result<Option<&str>, Error> {
    if let Some(Value::String(seller)) = field(&row.payload, "sellerAccountId")?
        && !js::trim(seller).is_empty()
    {
        return Ok(Some(seller));
    }
    Ok(row
        .stream
        .strip_prefix(SELL_LIST_STREAM_PREFIX)
        .filter(|seller| !seller.is_empty()))
}

//! `POST /account/economics/resolve`: what a sale of one stock item would cost its seller at a price, a
//! time and a place they name. A port of the route in `economics/api/route.ts`. It stores nothing.

use crate::{
    Row,
    economics::Economics,
    overrides::{Scope, closed},
    refused, text,
};
use chase_sets_api_mounts::{
    Answer, Body, Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_pricing_economics_resolver::{Place, Refused, Request, instant_ms};
use http::StatusCode;
use serde_json::Value;

const CONNECTION: &str = "SELECT provider_key, environment FROM channel_connections
     WHERE account_id = $1 AND connection_id = $2";
/// `assertOpaqueId`
const LONGEST_ID: usize = 128;

struct Asked<'a> {
    scope: Scope<'a>,
    at: &'a str,
    request: Request,
}

impl<'a> Asked<'a> {
    /// `parseAuthenticatedResolveEconomicsRequest`
    fn read(body: &'a Value, account: &str) -> Option<Self> {
        let fields = [
            "catalogItemId",
            "effectiveAt",
            "inventoryItemId",
            "marketUnitPrice",
            "quantity",
            "scope",
        ];
        let body = closed(body, &fields)?;
        let price = closed(&body["marketUnitPrice"], &["amount", "currency"])?;
        let quantity = body["quantity"].as_f64().filter(|it| it.fract() == 0.0)?;
        let request = Request {
            account_id: account.to_owned(),
            catalog_item_id: body["catalogItemId"].as_str()?.to_owned(),
            inventory_item_id: body["inventoryItemId"].as_str()?.to_owned(),
            unit_price: price["amount"].as_str()?.to_owned(),
            currency: price["currency"].as_str()?.to_owned(),
            quantity: quantity as i64,
        };
        let at = body["effectiveAt"].as_str()?;
        instant_ms(at)?;
        request.is_sound().then_some(Self {
            scope: Scope::read(&body["scope"])?,
            at,
            request,
        })
    }
}

pub async fn resolve(
    economics: Economics<'_>,
    channels: &Pool,
    account: &str,
    body: Body,
) -> Result<Answer, Failed> {
    let body = match body.read().await {
        Ok(body) => coerce::parse(&body).unwrap_or_default(),
        Err(refused) => return Ok(refused),
    };
    let Some(asked) = Asked::read(&body, account) else {
        let code = "invalid-economics-request";
        return Ok(refused(StatusCode::BAD_REQUEST, code));
    };
    let place = match asked.scope {
        Scope::Marketplace => Place::marketplace(),
        Scope::Channel(id) => match connected(channels, account, id).await? {
            Some(place) => place,
            None => {
                let code = "channel-connection-not-found";
                return Ok(refused(StatusCode::NOT_FOUND, code));
            }
        },
    };
    // The TypeScript asks the database for this one too, which takes no such text.
    if asked.request.catalog_item_id.contains('\0') {
        return Err(Failed("a card's id cannot be looked for".into()));
    }
    match economics
        .resolve_in(&place, asked.at, asked.request)
        .await?
    {
        Ok(resolution) => Ok(Answer::ok(resolution.json())),
        Err(Refused(what)) => Err(Failed(
            format!("the Economics cannot be told: {what}").into(),
        )),
    }
}

/// `getPublicChannelConnection`, as far as Economics use it.
async fn connected(channels: &Pool, account: &str, id: &str) -> Result<Option<Place>, Failed> {
    if id.chars().count() > LONGEST_ID {
        return Err(Failed("a connection's id is too long".into()));
    }
    let rows = rows::all(channels, CONNECTION, &[Bind::Text(account), Bind::Text(id)]).await?;
    let place = |row: &Row| {
        let provider = text(row, "provider_key")?;
        Ok(Place::channel(id, provider, text(row, "environment")?))
    };
    rows.first().map(place).transpose()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn asking() -> Value {
        json!({
            "catalogItemId": "cat_1",
            "effectiveAt": "2026-12-01T10:00:00Z",
            "inventoryItemId": "inv_1",
            "marketUnitPrice": { "amount": "12.50", "currency": "usd" },
            "quantity": 2.0,
            "scope": { "kind": "native-marketplace" },
        })
    }

    #[test]
    fn a_request_says_all_of_it_and_nothing_else() {
        let body = asking();
        let asked = Asked::read(&body, "acc_1").unwrap();
        assert_eq!(asked.scope, Scope::Marketplace);
        assert_eq!(
            (asked.at, asked.request.quantity),
            ("2026-12-01T10:00:00Z", 2)
        );
        assert_eq!(asked.request.account_id, "acc_1");
        let price =
            |amount: Value, currency: &str| json!({ "amount": amount, "currency": currency });
        for (name, value) in [
            ("accountId", json!("acc_2")),
            ("providerKey", json!("ebay")),
            ("catalogItemId", json!("")),
            ("inventoryItemId", json!("inv_1 ")),
            ("effectiveAt", json!("2026-12-01")),
            ("effectiveAt", json!(1)),
            ("marketUnitPrice", price(json!(12.5), "usd")),
            ("marketUnitPrice", price(json!("12.5"), "usd")),
            ("marketUnitPrice", price(json!("12.50"), "USD")),
            ("marketUnitPrice", json!("12.50")),
            ("quantity", json!(0)),
            ("quantity", json!(1.5)),
            ("quantity", json!("1")),
            ("quantity", json!(1e300)),
            ("scope", json!("native-marketplace")),
            ("scope", json!({ "kind": "channel-connection" })),
        ] {
            let mut body = asking();
            body[name] = value;
            assert!(Asked::read(&body, "acc_1").is_none(), "{body}");
        }
        for name in asking().as_object().unwrap().keys() {
            let mut body = asking();
            body.as_object_mut().unwrap().remove(name);
            assert!(Asked::read(&body, "acc_1").is_none(), "{name}");
        }
    }
}

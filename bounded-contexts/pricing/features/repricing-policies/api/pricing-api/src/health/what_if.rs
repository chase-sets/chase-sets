//! What a seller's whole stock would list for if it could wait longer, or had to earn more a day: overall
//! and by product line. `portfolio-what-if.ts`.

use crate::{Row, categories, counted, economics::Economics, text};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_pricing_economics_resolver::{Request, Resolution};
use chase_sets_pricing_js_math::log;
use chase_sets_pricing_repricing_round_inputs::curves;
use chase_sets_pricing_repricing_round_planner::{
    DemandCurve, Document, Economics as Terms, Refusal, money, net_proceeds,
    preview::{
        DAILY_RETURN_HURDLES, HurdleScenario, PreviewCurve, PreviewListing, horizon_model, sweep,
        sweep_hash,
    },
};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::HashMap;

/// How many listings are read at once.
pub const PAGE: usize = 500;

const LISTINGS: &str = "SELECT listing_id, inventory_item_id, catalog_catalog_item_id, product_id, \
        price_amount::text, price_currency_code \
    FROM pricing_market_listing_inputs \
    WHERE seller_account_id = $1 AND status = 'active' \
        AND ($2::text IS NULL OR listing_id > $2) \
    ORDER BY listing_id ASC LIMIT $3";

/// `readCatalogItemProductLineInputs`
const LINES: &str = "SELECT catalog_item_id, product_line_reference_id, product_line_name \
    FROM pricing_catalog_item_inputs WHERE catalog_item_id = ANY($1::text[])";

const NO_LINE: &str = "__none__";

/// `WhatIfListing`
struct Listing {
    id: String,
    price: String,
    /// None where it is not known. Such a listing is only counted.
    currency: Option<String>,
    line: Option<Line>,
    /// The place of its product's curve, when that is in its currency.
    curve: Option<usize>,
    economics: Option<Document<Terms>>,
    /// None where its Economics are not resolved.
    cost: Option<Cost>,
}

#[derive(Clone)]
struct Line {
    id: String,
    name: Value,
}

/// What a unit cost, as a share of its market and what is taken off it, and how long its money takes to
/// come back after a sale.
#[derive(Clone, Copy)]
struct Cost {
    share: i128,
    discount: i128,
    turnaround: f64,
}

/// `readWhatIf`: what cannot be told does not hold up the rest of the answer.
pub async fn told(economics: Economics<'_>, account: &str, now: &str) -> Value {
    match portfolios(economics, account, now).await {
        Ok(portfolios) => json!({ "portfolios": portfolios }),
        Err(error) => {
            tracing::warn!(
                r#type = "pricing.pricing-health.what-if-failed",
                reason = %error,
                "What a seller's stock would list for could not be told."
            );
            json!({ "status": "unavailable" })
        }
    }
}

async fn portfolios(
    economics: Economics<'_>,
    account: &str,
    now: &str,
) -> Result<Vec<Value>, Failed> {
    let (listings, curves) = listed(economics, account, now).await?;
    if listings.is_empty() {
        return Ok(Vec::new());
    }
    // Every listing is priced at every hurdle, which takes long for a large stock.
    let priced = tokio::task::spawn_blocking(move || {
        priced(&listings, &curves).map_err(|refusal| Failed(refusal.to_string()))
    });
    priced
        .await
        .map_err(|_| Failed("the preview of a portfolio stopped".into()))?
}

/// `assemblePortfolio`: every active listing of a seller, by the page. Ids that are not in the order of
/// their code units are refused.
async fn stocked(db: &Pool, account: &str) -> Result<Vec<Row>, Failed> {
    let mut listings: Vec<Row> = Vec::new();
    loop {
        let after = listings.last().map(|last| text(last, "listing_id"));
        let after = after.transpose()?;
        let of = [
            Bind::Text(account),
            Bind::Maybe(after),
            Bind::Whole(PAGE as i64),
        ];
        let page = rows::all(db, LISTINGS, &of).await?;
        let ids = page.iter().map(|row| text(row, "listing_id"));
        let ids = after.map(Ok).into_iter().chain(ids);
        let ids: Vec<&str> = ids.collect::<Result<_, _>>()?;
        let is_ordered = |pair: &[&str]| pair[0].encode_utf16().lt(pair[1].encode_utf16());
        if !ids.windows(2).all(is_ordered) {
            return Err(Failed("listings are not in the order of their ids".into()));
        }
        let is_last = page.len() < PAGE;
        listings.extend(page);
        if is_last {
            return Ok(listings);
        }
    }
}

async fn listed(
    economics: Economics<'_>,
    account: &str,
    now: &str,
) -> Result<(Vec<Listing>, Vec<DemandCurve>), Failed> {
    let db = economics.db;
    let rows = stocked(db, account).await?;
    let mut items = Vec::with_capacity(rows.len());
    let mut places = HashMap::new();
    let (mut asked_items, mut asked_ids) = (Vec::new(), Vec::new());
    for row in &rows {
        let product = (
            text(row, "catalog_catalog_item_id")?,
            text(row, "product_id")?,
        );
        items.push(product.0);
        places.entry(product).or_insert_with(|| {
            asked_items.push(product.0);
            asked_ids.push(product.1);
            asked_ids.len() - 1
        });
    }

    let of = [
        Bind::Texts(&asked_items),
        Bind::Texts(&asked_ids),
        Bind::Text(now),
    ];
    let mut curves = Vec::new();
    let mut served = HashMap::new();
    for mut row in rows::all(db, curves::SERVED, &of).await? {
        let place = counted(&row, "place")? as usize;
        let curve = row.remove("curve").unwrap_or_default();
        let mut curve: DemandCurve = rows::read(curve)?;
        let Some(currency) = curve.currency_code.as_deref().map(coded) else {
            continue;
        };
        curve.currency_code = Some(currency);
        served.insert(place - 1, curves.len());
        curves.push(curve);
    }
    let mut lines = HashMap::new();
    for row in rows::all(db, LINES, &[Bind::Texts(&items)]).await? {
        if let Some(id) = row["product_line_reference_id"].as_str() {
            let (id, name) = (id.to_owned(), row["product_line_name"].clone());
            lines.insert(text(&row, "catalog_item_id")?.to_owned(), Line { id, name });
        }
    }

    let mut listings = Vec::with_capacity(rows.len());
    let mut requests = Vec::new();
    let mut requested = Vec::new();
    for (place, (row, item)) in rows.iter().zip(items).enumerate() {
        let currency = row["price_currency_code"].as_str().map(coded);
        let currency = currency.filter(|code| !code.is_empty());
        let price = text(row, "price_amount")?;
        let stock = row["inventory_item_id"]
            .as_str()
            .filter(|id| !id.is_empty());
        if let (Some(currency), Some(stock)) = (&currency, stock) {
            requested.push(place);
            requests.push(Request {
                account_id: account.to_owned(),
                catalog_item_id: item.to_owned(),
                inventory_item_id: stock.to_owned(),
                unit_price: price.to_owned(),
                currency: currency.to_lowercase(),
                quantity: 1,
            });
        }
        let curve = served
            .get(&places[&(item, text(row, "product_id")?)])
            .copied();
        listings.push(Listing {
            id: text(row, "listing_id")?.to_owned(),
            price: price.to_owned(),
            line: lines.get(item).cloned(),
            curve: curve.filter(|curve| curves[*curve].currency_code == currency),
            currency,
            economics: None,
            cost: None,
        });
    }
    let resolved = economics.resolve(now, &requests).await?;
    for (place, resolved) in requested.into_iter().zip(resolved) {
        let resolved = resolved.map_err(|refused| Failed(refused.to_string()))?;
        listings[place].cost = cost(&resolved)?;
        let terms = Document::new(resolved.for_goal()).map_err(|_| rows::unread())?;
        listings[place].economics = Some(terms);
    }
    Ok((listings, curves))
}

/// A currency as listings and curves are matched by it.
fn coded(currency: &str) -> String {
    js::trim(currency).to_uppercase()
}

fn cost(resolved: &Resolution) -> Result<Option<Cost>, Failed> {
    let resolved = resolved.json();
    if resolved["kind"] != "resolved" {
        return Ok(None);
    }
    let fact = |name: &str| &resolved["economics"]["facts"][name]["effectiveValue"];
    let discount = fact("costBasisDiscountPerUnitAmount")["amount"].as_str();
    let cost = fact("costBasisShareOfMarketBps")
        .as_i64()
        .zip(discount.and_then(|amount| money::cents(amount).ok()))
        .zip(fact("turnaroundDays").as_f64());
    let ((share, discount), turnaround) = cost.ok_or_else(rows::unread)?;
    Ok(Some(Cost {
        share: share.into(),
        discount,
        turnaround,
    }))
}

/// A listing with what the planner makes of it.
type Priced<'a> = (&'a Listing, PreviewListing<'a>);

fn priced(listings: &[Listing], curves: &[DemandCurve]) -> Result<Vec<Value>, Refusal> {
    let curves: Vec<PreviewCurve> = curves
        .iter()
        .map(PreviewCurve::new)
        .collect::<Result<_, _>>()?;
    let priced = listings.iter().map(|own| {
        let curve = own.curve.map(|place| &curves[place]);
        let preview = PreviewListing::new(&own.id, &own.price, curve, own.economics.as_ref())?;
        Ok((own, preview))
    });
    let priced: Vec<Priced> = priced.collect::<Result<_, Refusal>>()?;

    let all: Vec<&Priced> = priced.iter().collect();
    let mut told = vec![summary("overall", "Overall portfolio".into(), None, &all)?];
    let (mut lines, mut others): (Vec<(&Line, Vec<&Priced>)>, Vec<&Priced>) = Default::default();
    let mut places = HashMap::new();
    for own in &priced {
        let Some(line) = own.0.line.as_ref().filter(|line| line.id != NO_LINE) else {
            others.push(own);
            continue;
        };
        let place = *places.entry(line.id.as_str()).or_insert(lines.len());
        if place == lines.len() {
            lines.push((line, Vec::new()));
        }
        lines[place].1.push(own);
    }
    lines.sort_by(|(left, _), (right, _)| categories::compared(&left.id, &right.id));
    for (line, own) in &lines {
        let name = match &line.name {
            Value::Null => json!(line.id),
            name => name.clone(),
        };
        told.push(summary(&line.id, name, Some(&line.id), own)?);
    }
    if !others.is_empty() {
        told.push(summary(NO_LINE, "No product line".into(), None, &others)?);
    }
    Ok(told)
}

/// `summarizePortfolio`: of the listings in the currency of the first that has one.
fn summary(
    key: &str,
    label: Value,
    line: Option<&str>,
    listings: &[&Priced],
) -> Result<Value, Refusal> {
    let currency = listings.iter().find_map(|(own, _)| own.currency.as_deref());
    let currency = currency.unwrap_or("USD");
    let is_included = |own: &&&Priced| own.0.currency.as_deref() == Some(currency);
    let included: Vec<&Priced> = listings.iter().filter(is_included).copied().collect();
    let previews: Vec<&PreviewListing> = included.iter().map(|(_, preview)| preview).collect();

    let horizon = horizon_model(&previews)?;
    let scenarios = sweep(&previews, &DAILY_RETURN_HURDLES)?;
    let scenarios: Vec<(HurdleScenario, Cycle)> = scenarios
        .into_iter()
        .map(|scenario| {
            let cycle = cycle(scenario.daily_return_hurdle, &included)?;
            Ok((scenario, cycle))
        })
        .collect::<Result<_, Refusal>>()?;
    let mut configured: Vec<f64> = Vec::new();
    for (own, _) in &included {
        let hurdle = own.economics.as_ref().map(|own| hurdle(own.json()));
        let hurdle = hurdle.transpose()?.flatten();
        configured.extend(hurdle.filter(|own| !configured.contains(own)));
    }
    configured.sort_by(f64::total_cmp);

    let mut best: Option<(&HurdleScenario, &Cycle, f64)> = None;
    for (scenario, cycle) in &scenarios {
        let earned = cycle.daily_return.filter(|own| *own > 0.0);
        if let Some(earned) = earned
            && best.is_none_or(|(_, _, most)| earned > most)
        {
            best = Some((scenario, cycle, earned));
        }
    }
    let now = match configured.as_slice() {
        [only] => Some(cycle(*only, &included)?),
        _ => None,
    };
    let moved = best.map(|(_, cycle, _)| cycle).zip(now.as_ref());
    let value_delta = moved.map(|(best, now)| money::signed_amount(best.value - now.value));
    let wait_delta = moved.and_then(|(best, now)| Some(best.wait? - now.wait?));
    let best = match best {
        Some((scenario, cycle, earned)) => json!({
            "dailyReturnHurdle": scenario.daily_return_hurdle,
            "dailyReturn": earned,
            "valueAmount": money::amount(cycle.value)?,
            "waitDays": cycle.wait,
        }),
        None => Value::Null,
    };
    let scenarios: Vec<Value> = scenarios
        .iter()
        .map(|(scenario, cycle)| {
            let mut told = json!(scenario);
            told["dailyReturn"] = json!(cycle.daily_return);
            told
        })
        .collect();
    Ok(json!({
        "key": key,
        "label": label,
        "productLineReferenceId": line,
        "listingCount": listings.len(),
        "excludedCurrencyCount": listings.len() - included.len(),
        "currencyCode": currency,
        "snapshotHash": sweep_hash(currency, &previews)?,
        "horizon": horizon,
        "hurdle": {
            "scenarios": scenarios,
            "configuredDailyReturnHurdles": configured,
            "best": best,
            "valueDeltaAmount": value_delta.transpose()?,
            "waitDeltaDays": wait_delta,
        },
    }))
}

/// The hurdle a seller's money has to beat now, when it is a number.
fn hurdle(economics: &Value) -> Result<Option<f64>, Refusal> {
    let fact = economics["dailyReturnHurdle"].as_object();
    let fact = fact.ok_or(Refusal::Unread("Economics without a hurdle"))?;
    Ok(fact.get("effectiveValue").and_then(Value::as_f64))
}

/// What the units whose Economics are known come to at one hurdle.
struct Cycle {
    /// In cents.
    value: i128,
    wait: Option<f64>,
    daily_return: Option<f64>,
}

/// `scenarioCycle`
fn cycle(hurdle: f64, listings: &[&Priced]) -> Result<Cycle, Refusal> {
    let (mut value, mut cost, mut proceeds, mut turnaround) = (0, 0, 0.0, 0.0);
    let mut waits = Vec::new();
    let mut count = 0.0;
    for (own, preview) in listings {
        let (Some(unit), Some(terms)) = (own.cost, &own.economics) else {
            continue;
        };
        let Terms::Resolved(terms) = &**terms else {
            continue;
        };
        for alone in sweep(&[preview], &[hurdle])? {
            let cents = money::cents(&alone.one_copy_value_amount)?;
            value += cents;
            proceeds += net_proceeds(cents as f64 / 100.0, terms)?;
            waits.extend(alone.wait.map(|wait| wait.median_days));
        }
        cost += money::cents(&own.price)? * unit.share - unit.discount * 10_000;
        turnaround += unit.turnaround;
        count += 1.0;
    }
    waits.sort_by(f64::total_cmp);
    let wait = waits.get(waits.len().saturating_sub(1) / 2).copied();
    let daily_return = wait.and_then(|wait| {
        let cost = cost as f64 / 1_000_000.0;
        let days = wait + turnaround / count;
        let is_earning = proceeds > 0.0 && cost > 0.0 && days > 0.0;
        let earned = is_earning.then(|| log(proceeds / cost) / days);
        earned.filter(|own| own.is_finite())
    });
    Ok(Cycle {
        value,
        wait,
        daily_return,
    })
}
